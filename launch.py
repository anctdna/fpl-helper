#!/usr/bin/env python3
"""One-click launcher for FPL Helper.

Double-click the file for your system (or run ``python3 launch.py``) and the app
takes care of everything:

  * creates the virtual environment and installs dependencies on first start;
  * reuses a server that is already running instead of starting a second one;
  * picks the next free port if 8000 is busy;
  * opens the interface in the default browser;
  * prints a readable address and keeps serving until Ctrl+C.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
IS_WINDOWS = os.name == "nt"
VENV_DIR = ROOT / ".venv"
VENV_PYTHON = VENV_DIR / ("Scripts/python.exe" if IS_WINDOWS else "bin/python")
DEFAULT_PORT = int(os.environ.get("FPL_PORT") or os.environ.get("PORT") or 8000)
DEFAULT_HOST = os.environ.get("FPL_HOST", "0.0.0.0")

MIN_PYTHON = (3, 10)

# pip must never prompt and must fail in bounded time instead of hanging:
# a silent credential/proxy prompt or the default 5 retries used to look frozen.
PIP_INSTALL_FLAGS = [
    "--disable-pip-version-check",
    "--no-input",
    "--prefer-binary",
    "--progress-bar", "off",
    "--timeout", "30",
    "--retries", "2",
]

BANNER = """
  FPL Helper
  ---------------------------------------------
  Интерфейс:  {url}
  API-доки:   {url}/api/docs
{phone_line}
  Остановка:  Ctrl+C в этом окне

  Если браузер не открылся — скопируйте адрес выше.
"""

PHONE_LINE = """  Телефон:    {url}   ← откройте этот адрес на телефоне (та же Wi-Fi)
"""


# --------------------------------------------------------------------- helpers
def prepare_console() -> None:
    """Make Cyrillic output safe on legacy Windows consoles and piped streams.

    Python talks to a Windows console through the Unicode API, but redirected
    output falls back to the ANSI code page and used to raise
    ``UnicodeEncodeError`` for Russian text. Switching the streams to UTF-8
    with ``errors="replace"`` costs nothing and removes the whole class of
    problems; the console code page is aligned too, so child processes agree.
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError, OSError):
            pass
    if not IS_WINDOWS:
        return
    try:
        import ctypes

        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        kernel32.SetConsoleOutputCP(65001)
        kernel32.SetConsoleCP(65001)
    except Exception:
        pass


def launcher_problems() -> list[str]:
    """Static checks for the double-click shortcuts (Windows parses .bat oddly)."""
    problems: list[str] = []
    bat = ROOT / "FPL-Helper.bat"
    if not bat.exists():
        return ["FPL-Helper.bat не найден — запускайте python launch.py"]
    data = bat.read_bytes()
    if any(byte > 127 for byte in data):
        problems.append(
            "В FPL-Helper.bat есть не-ASCII символы: cmd.exe читает .bat в кодировке "
            "консоли и превращает такие строки в «не является внутренней командой»"
        )
    if data.count(b"\r\n") != data.count(b"\n"):
        problems.append(
            "FPL-Helper.bat сохранён с переводами строк LF: Windows ждёт CRLF и "
            "может выполнять обрывки строк. Перезагрузите файл из репозитория"
        )
    return problems


def venv_ready(python: Path) -> bool:
    """True when the project venv exists and has every runtime dependency."""
    if not python.exists():
        return False
    try:
        probe = subprocess.run(
            [str(python), "-c", "import fastapi, uvicorn, scipy, pandas, numpy"],
            capture_output=True, timeout=120,
        )
        return probe.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _venv_env() -> dict[str, str]:
    """Environment for pip: never prompt, never spam version checks."""
    env = dict(os.environ)
    env.update({
        "PIP_DISABLE_PIP_VERSION_CHECK": "1",
        "PIP_NO_INPUT": "1",       # a hidden keyring/proxy prompt used to hang forever
        "PYTHONUNBUFFERED": "1",
        "PYTHONIOENCODING": "utf-8",
    })
    return env


def stream_command(command: list[str], *, label: str,
                   env: dict[str, str] | None = None,
                   heartbeat: float = 15.0,
                   advice: str | None = None,
                   advice_after: float = 180.0) -> int:
    """Run a slow command, echoing its output live and proving it is alive.

    pip prints nothing while it downloads tens of megabytes of wheels, which
    looks exactly like a frozen window. Every line is echoed immediately and a
    heartbeat is printed when nothing arrived for a while, so a genuinely slow
    download is never mistaken for a hang.
    """
    print(f"▶ {label}", flush=True)
    started = time.time()
    last_output = [started]
    stop = threading.Event()

    advised = [False]

    def beat() -> None:
        while not stop.wait(heartbeat):
            seconds = int(time.time() - started)
            if time.time() - last_output[0] >= heartbeat - 0.5:
                print(f"   … {seconds} с: работа идёт, окно не зависло", flush=True)
            if advice and not advised[0] and seconds >= advice_after:
                advised[0] = True
                print()
                print(advice, flush=True)
                print()

    try:
        proc = subprocess.Popen(
            command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, bufsize=1, errors="replace", env=env,
        )
    except OSError as exc:
        print(f"   не удалось запустить команду: {exc}", flush=True)
        return 1

    threading.Thread(target=beat, daemon=True).start()
    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            last_output[0] = time.time()
            text = line.rstrip()
            if text:
                print(f"   {text}", flush=True)
        return proc.wait()
    except KeyboardInterrupt:
        proc.terminate()
        raise
    finally:
        stop.set()


SLOW_BUILD_ADVICE = (
    "   Это дольше обычного. Если в списке ниже нет строк «Downloading …whl», значит pip\n"
    "   собирает пакет из исходников: готового пакета для вашей версии Python нет.\n"
    "   Сборка scipy/pandas может идти десятки минут и часто заканчивается ошибкой.\n"
    "   Надёжный путь — Python 3.12 или 3.13: установите его с python.org и запустите\n"
    "       py -3.12 launch.py --reset-env"
)


def pypi_reachable(timeout: float = 5.0) -> bool:
    """Quick check that packages can be downloaded at all."""
    try:
        with urllib.request.urlopen("https://pypi.org/simple/pip/", timeout=timeout) as response:
            response.read(64)
            return True
    except Exception:
        return False


def _manual_install_hint() -> None:
    print()
    print("Не удалось поставить зависимости.")
    print("Что можно сделать:")
    print("  1. Проверьте интернет (в офисе часто нужен прокси: переменные HTTPS_PROXY/HTTP_PROXY).")
    print("  2. Повторите установку вручную — это покажет точную ошибку:")
    print(f'       "{VENV_PYTHON}" -m pip install -r "{ROOT / "requirements.txt"}"')
    print("  3. Если окружение создалось наполовину, пересоберите его:")
    print(f"       {Path(sys.executable).name} launch.py --reset-env")
    print("  4. Диагностика: python launch.py --check")
    print()
    print("Готовые сборки pandas и scipy есть для Python 3.10–3.13; на самой новой версии")
    print("pip может пытаться собрать их из исходников и застрять на этом надолго.")


def ensure_env(force: bool = False) -> Path:
    """Create the venv and install requirements if anything is missing."""
    if force and VENV_DIR.exists():
        print("Пересоздаю окружение с нуля…", flush=True)
        shutil.rmtree(VENV_DIR, ignore_errors=True)
    if venv_ready(VENV_PYTHON):
        return VENV_PYTHON

    # A half-created venv (interrupted download) has no python next to it.
    if VENV_DIR.exists() and not VENV_PYTHON.exists():
        shutil.rmtree(VENV_DIR, ignore_errors=True)

    print()
    print("Первый запуск: готовлю окружение.", flush=True)
    print("Скачивается около 100 МБ (pandas, scipy, numpy): на быстром канале — минута,")
    print("на медленном — дольше. Ниже видно, что происходит; закрывать окно не нужно.", flush=True)

    if not pypi_reachable():
        print()
        print("! pypi.org не отвечает. Если интернет за прокси, задайте HTTPS_PROXY и HTTP_PROXY,")
        print("  иначе установка будет висеть на попытках соединения.", flush=True)

    env = _venv_env()
    try:
        if not VENV_PYTHON.exists():
            code = stream_command([sys.executable, "-m", "venv", str(VENV_DIR)],
                                  label="Создаю виртуальное окружение (.venv)…", env=env,
                                  heartbeat=20)
            if code != 0:
                _manual_install_hint()
                raise SystemExit(1)
        stream_command(
            [str(VENV_PYTHON), "-m", "pip", "install", *PIP_INSTALL_FLAGS, "--quiet",
             "--upgrade", "pip"],
            label="Обновляю pip…", env=env, heartbeat=20,
        )
        code = stream_command(
            [str(VENV_PYTHON), "-m", "pip", "install", *PIP_INSTALL_FLAGS, "-r",
             str(ROOT / "requirements.txt")],
            label="Ставлю зависимости (самый долгий шаг)…", env=env, heartbeat=15,
            advice=SLOW_BUILD_ADVICE, advice_after=240,
        )
        if code != 0:
            _manual_install_hint()
            raise SystemExit(1)
    except OSError as exc:
        print(f"Ошибка запуска: {exc}")
        _manual_install_hint()
        raise SystemExit(1)
    except KeyboardInterrupt:
        print()
        print("Установка прервана. Запустите файл ещё раз — она продолжится с того же места.")
        raise SystemExit(1)

    if not venv_ready(VENV_PYTHON):
        _manual_install_hint()
        raise SystemExit(1)
    print()
    print("Окружение готово.", flush=True)
    return VENV_PYTHON


def in_project_venv() -> bool:
    try:
        return Path(sys.prefix).resolve() == VENV_DIR.resolve()
    except OSError:
        return False


def lan_address() -> str | None:
    """Best-effort local-network IP so a phone on the same Wi-Fi can connect."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        # No packet is actually sent: connect() only picks the outbound interface.
        sock.connect(("8.8.8.8", 80))
        address = sock.getsockname()[0]
    except OSError:
        return None
    finally:
        sock.close()
    # Loopback and link-local (169.254.x — "no network") addresses are useless here.
    if not address or address.startswith(("127.", "169.254.")):
        return None
    return address


def is_our_server(port: int, host: str = "127.0.0.1") -> bool:
    try:
        url = f"http://{host}:{port}/api/health"
        with urllib.request.urlopen(url, timeout=0.7) as response:
            payload = json.loads(response.read().decode("utf-8"))
            return payload.get("ok") is True
    except Exception:
        return False


def port_is_free(port: int, host: str = "0.0.0.0") -> bool:
    """Binding is the reliable check: a full listen backlog refuses connects."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        try:
            sock.bind((host, port))
        except OSError:
            return False
        return True


def resolve_port(preferred: int) -> tuple[int, bool]:
    """Return (port, already_running) walking upwards from the preferred port."""
    for offset in range(0, 25):
        port = preferred + offset
        if is_our_server(port):
            return port, True
        if port_is_free(port):
            return port, False
    raise RuntimeError("Не удалось найти свободный порт — закройте лишние приложения.")


def open_browser_when_ready(url: str, port: int, timeout: float = 60.0) -> None:
    def worker() -> None:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if is_our_server(port):
                try:
                    webbrowser.open(url)
                except Exception:
                    pass
                return
            time.sleep(0.4)

    threading.Thread(target=worker, daemon=True).start()


def already_running(url: str) -> int:
    print(f"FPL Helper уже запущен: {url}")
    print("Открываю браузер. Повторный сервер не нужен.")
    try:
        webbrowser.open(url)
    except Exception:
        pass
    return 0


# ------------------------------------------------------------------------ main
def main(argv: list[str] | None = None) -> int:
    prepare_console()
    if sys.version_info < MIN_PYTHON:
        current = ".".join(str(part) for part in sys.version_info[:3])
        print(f"FPL Helper требует Python {MIN_PYTHON[0]}.{MIN_PYTHON[1]} или новее, "
              f"а запущен {current}. Установите новый Python с python.org.")
        return 1
    parser = argparse.ArgumentParser(
        description="Запуск FPL Helper: сервер + браузер в один клик.",
    )
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="порт (по умолчанию 8000)")
    parser.add_argument("--host", default=DEFAULT_HOST,
                        help="адрес (0.0.0.0 — доступ из локальной сети, 127.0.0.1 — только этот компьютер)")
    parser.add_argument("--no-browser", action="store_true", help="не открывать браузер")
    parser.add_argument("--reload", action="store_true", help="автоперезагрузка при правках кода")
    parser.add_argument("--check", action="store_true", help="показать окружение и выйти")
    parser.add_argument("--env-only", action="store_true", help="только подготовить окружение")
    parser.add_argument("--reset-env", action="store_true",
                        help="удалить .venv и собрать окружение заново")
    args = parser.parse_args(argv)

    if args.check:
        print(f"Корень проекта: {ROOT}")
        print(f"Система: {platform.platform()}")
        print(f"Текущий Python: {sys.executable} ({platform.python_version()})")
        ready = venv_ready(VENV_PYTHON)
        print(f"Virtualenv: {VENV_DIR} (готов: {ready})")
        print(f"Кодировка вывода: {sys.stdout.encoding}")
        if not ready:
            online = pypi_reachable(timeout=4.0)
            print(f"pypi.org: {'доступен' if online else 'НЕ доступен — установка зависнет'}")
            if not online and (os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY")):
                print("  (прокси задан, проверьте его доступность)")
        try:
            port, running = resolve_port(args.port)
            state = "уже работает FPL Helper" if running else "свободен"
            print(f"Порт {args.port}: {state}" + ("" if port == args.port else f", будет взят {port}"))
        except RuntimeError as exc:
            print(f"Порт {args.port}: {exc}")
        problems = launcher_problems()
        if problems:
            print("Ярлык Windows:")
            for problem in problems:
                print(f"  ! {problem}")
        else:
            print("Ярлык Windows: в порядке")
        print(f"Адрес по умолчанию: http://localhost:{args.port}")
        return 0

    if args.env_only:
        print(ensure_env(force=args.reset_env))
        return 0

    os.chdir(ROOT)

    # Started by the system Python (double-click, `python3 launch.py`)? Move into the venv.
    if not in_project_venv():
        python = ensure_env(force=args.reset_env)
        command = [str(python), str(Path(__file__).resolve()), *sys.argv[1:]]
        if IS_WINDOWS:
            return subprocess.call(command)
        os.execv(str(python), command)

    port, running = resolve_port(args.port)
    url = f"http://localhost:{port}"
    if running:
        return already_running(url)
    if port != args.port:
        print(f"Порт {args.port} занят — использую {port}.")

    if not args.no_browser:
        open_browser_when_ready(url, port)
    phone_line = ""
    if args.host in ("0.0.0.0", "::", ""):
        lan = lan_address()
        if lan:
            phone_line = PHONE_LINE.format(url=f"http://{lan}:{port}")
    print(BANNER.format(url=url, phone_line=phone_line.rstrip("\n")), flush=True)

    import uvicorn

    try:
        if args.reload:
            uvicorn.run("app.main:app", host=args.host, port=port, reload=True,
                        reload_dirs=[str(ROOT / "app")])
        else:
            from app.main import app as application

            uvicorn.run(application, host=args.host, port=port, log_level="info",
                        access_log=False)
    except KeyboardInterrupt:
        pass
    print("\nСервер остановлен. До встречи!")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(0)
    except SystemExit:
        raise
    except Exception:
        import traceback

        traceback.print_exc()
        print()
        print("FPL Helper не запустился. Скопируйте текст выше — по нему видно причину.")
        print(f"Проверить окружение: {sys.executable} launch.py --check")
        raise SystemExit(1)
