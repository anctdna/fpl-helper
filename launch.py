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

BANNER = """
  FPL Helper
  ---------------------------------------------
  Интерфейс:  {url}
  API-доки:   {url}/api/docs
  Остановка:  Ctrl+C в этом окне

  Если браузер не открылся — скопируйте адрес выше.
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


def ensure_env() -> Path:
    """Create the venv and install requirements if anything is missing."""
    if venv_ready(VENV_PYTHON):
        return VENV_PYTHON
    print("Первый запуск: готовлю окружение, это займёт около минуты…", flush=True)
    try:
        if not VENV_PYTHON.exists():
            subprocess.run([sys.executable, "-m", "venv", str(VENV_DIR)], check=True)
        subprocess.run([str(VENV_PYTHON), "-m", "pip", "install", "--quiet", "--upgrade", "pip"],
                       check=False)
        subprocess.run(
            [str(VENV_PYTHON), "-m", "pip", "install", "--quiet", "-r",
             str(ROOT / "requirements.txt")],
            check=True,
        )
    except (OSError, subprocess.CalledProcessError) as exc:
        print()
        print("Не удалось подготовить окружение.")
        print("Проверьте подключение к интернету и запустите файл ещё раз.")
        print(f"Подробности: {exc}")
        raise SystemExit(1)
    print("Окружение готово.", flush=True)
    return VENV_PYTHON


def in_project_venv() -> bool:
    try:
        return Path(sys.prefix).resolve() == VENV_DIR.resolve()
    except OSError:
        return False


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
    args = parser.parse_args(argv)

    if args.check:
        print(f"Корень проекта: {ROOT}")
        print(f"Система: {platform.platform()}")
        print(f"Текущий Python: {sys.executable} ({platform.python_version()})")
        print(f"Virtualenv: {VENV_DIR} (готов: {venv_ready(VENV_PYTHON)})")
        print(f"Кодировка вывода: {sys.stdout.encoding}")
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
        print(ensure_env())
        return 0

    os.chdir(ROOT)

    # Started by the system Python (double-click, `python3 launch.py`)? Move into the venv.
    if not in_project_venv():
        python = ensure_env()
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
    print(BANNER.format(url=url), flush=True)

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
