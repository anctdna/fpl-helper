"""First-run environment setup: progress feedback instead of a frozen window.

pip is silent while it downloads ~100 MB of wheels. With ``--quiet`` the
window showed a single line for minutes, which users report as "hangs for five
minutes". These tests pin the behaviour that replaced it.
"""
from __future__ import annotations

import subprocess
import sys
import time

import pytest

import launch


def test_pip_flags_prevent_prompts_and_endless_retries():
    flags = launch.PIP_INSTALL_FLAGS
    assert "--no-input" in flags, "скрытый запрос пароля/прокси подвешивал установку"
    assert "--prefer-binary" in flags, "колёса должны ставиться вместо сборки из исходников"
    assert flags[flags.index("--timeout") + 1] == "30"
    assert flags[flags.index("--retries") + 1] == "2"
    assert "--progress-bar" in flags


def test_stream_command_echoes_output_and_returns_code(capsys):
    code = launch.stream_command(
        [sys.executable, "-c", "print('hello'); print('world')"],
        label="Тестовая команда", heartbeat=30,
    )
    out = capsys.readouterr().out
    assert code == 0
    assert "Тестовая команда" in out
    assert "hello" in out and "world" in out


def test_stream_command_reports_failures(capsys):
    code = launch.stream_command(
        [sys.executable, "-c", "import sys; print('boom'); sys.exit(3)"],
        label="Падающая команда", heartbeat=30,
    )
    out = capsys.readouterr().out
    assert code == 3
    assert "boom" in out


def test_stream_command_proves_liveness_while_silent(capsys):
    """A silent download must print a heartbeat instead of looking frozen."""
    started = time.time()
    code = launch.stream_command(
        [sys.executable, "-c", "import time; time.sleep(1.6)"],
        label="Молчаливая команда", heartbeat=0.4,
    )
    elapsed = time.time() - started
    out = capsys.readouterr().out
    assert code == 0
    assert elapsed < 10
    assert "окно не зависло" in out


def test_stream_command_handles_missing_program(capsys):
    code = launch.stream_command(["definitely-not-a-real-program-xyz"], label="Нет программы")
    assert code == 1
    assert "не удалось запустить" in capsys.readouterr().out


def test_pypi_reachable_is_false_without_network(monkeypatch):
    def boom(*args, **kwargs):
        raise OSError("no network")

    monkeypatch.setattr(launch.urllib.request, "urlopen", boom)
    assert launch.pypi_reachable(timeout=0.1) is False


def test_ensure_env_skips_install_when_ready(monkeypatch, capsys):
    monkeypatch.setattr(launch, "venv_ready", lambda python: True)
    calls = []
    monkeypatch.setattr(launch, "stream_command", lambda *a, **k: calls.append(a) or 0)
    assert launch.ensure_env() == launch.VENV_PYTHON
    assert calls == []
    assert "Первый запуск" not in capsys.readouterr().out


def test_ensure_env_explains_how_to_recover(monkeypatch, tmp_path, capsys):
    venv = tmp_path / ".venv"
    monkeypatch.setattr(launch, "VENV_DIR", venv)
    monkeypatch.setattr(launch, "VENV_PYTHON", venv / "bin" / "python")
    monkeypatch.setattr(launch, "venv_ready", lambda python: False)
    monkeypatch.setattr(launch, "pypi_reachable", lambda timeout=5.0: True)
    monkeypatch.setattr(launch, "stream_command", lambda *a, **k: 1)

    with pytest.raises(SystemExit) as exc:
        launch.ensure_env()
    assert exc.value.code == 1
    out = capsys.readouterr().out
    assert "Не удалось поставить зависимости" in out
    assert "--reset-env" in out
    assert "HTTPS_PROXY" in out
    assert "requirements.txt" in out


def test_ensure_env_warns_about_missing_network(monkeypatch, tmp_path, capsys):
    venv = tmp_path / ".venv"
    monkeypatch.setattr(launch, "VENV_DIR", venv)
    monkeypatch.setattr(launch, "VENV_PYTHON", venv / "bin" / "python")
    monkeypatch.setattr(launch, "venv_ready", lambda python: False)
    monkeypatch.setattr(launch, "pypi_reachable", lambda timeout=5.0: False)
    monkeypatch.setattr(launch, "stream_command", lambda *a, **k: 0)

    with pytest.raises(SystemExit):
        launch.ensure_env()
    out = capsys.readouterr().out
    assert "pypi.org не отвечает" in out


def test_ensure_env_installs_requirements_with_our_flags(monkeypatch, tmp_path, capsys):
    venv = tmp_path / ".venv"
    python = venv / "bin" / "python"
    venv.mkdir()
    python.parent.mkdir(parents=True, exist_ok=True)
    python.write_text("", encoding="utf-8")
    installed = [False]
    commands = []

    monkeypatch.setattr(launch, "VENV_DIR", venv)
    monkeypatch.setattr(launch, "VENV_PYTHON", python)
    monkeypatch.setattr(launch, "venv_ready", lambda target: installed[0] and target == python)
    monkeypatch.setattr(launch, "pypi_reachable", lambda timeout=5.0: True)

    def fake_stream(command, **kwargs):
        commands.append(command)
        if "-r" in command:
            installed[0] = True
        return 0

    monkeypatch.setattr(launch, "stream_command", fake_stream)
    result = launch.ensure_env()

    assert result == python
    install = next(cmd for cmd in commands if "-r" in cmd)
    assert install[:3] == [str(python), "-m", "pip"]
    assert install[install.index("-r") + 1].endswith("requirements.txt")
    for flag in ("--no-input", "--prefer-binary"):
        assert flag in install
    assert "Окружение готово" in capsys.readouterr().out


def test_ensure_env_rebuilds_a_broken_venv(monkeypatch, tmp_path, capsys):
    """A half-created .venv (interrupted download) is removed and rebuilt."""
    venv = tmp_path / ".venv"
    venv.mkdir()
    (venv / "pyvenv.cfg").write_text("broken", encoding="utf-8")
    monkeypatch.setattr(launch, "VENV_DIR", venv)
    monkeypatch.setattr(launch, "VENV_PYTHON", venv / "bin" / "python")
    monkeypatch.setattr(launch, "venv_ready", lambda python: False)
    monkeypatch.setattr(launch, "pypi_reachable", lambda timeout=5.0: True)
    monkeypatch.setattr(launch, "stream_command", lambda *a, **k: 1)

    with pytest.raises(SystemExit):
        launch.ensure_env()
    assert not venv.exists(), "битое окружение должно быть удалено"


def test_reset_env_flag_is_documented():
    result = subprocess.run(
        [sys.executable, str(launch.ROOT / "launch.py"), "--help"],
        capture_output=True, text=True, timeout=60,
    )
    assert result.returncode == 0
    assert "--reset-env" in result.stdout


def test_long_silent_step_prints_build_advice(capsys):
    """If pip is compiling from source the window explains it instead of hanging silently."""
    code = launch.stream_command(
        [sys.executable, "-c", "import time; time.sleep(1.4)"],
        label="Установка", heartbeat=0.3,
        advice=launch.SLOW_BUILD_ADVICE, advice_after=0.5,
    )
    out = capsys.readouterr().out
    assert code == 0
    assert "собирает пакет из исходников" in out
    assert "--reset-env" in out


def test_advice_is_not_repeated(capsys):
    launch.stream_command(
        [sys.executable, "-c", "import time; time.sleep(1.2)"],
        label="Установка", heartbeat=0.2,
        advice=launch.SLOW_BUILD_ADVICE, advice_after=0.1,
    )
    out = capsys.readouterr().out
    assert out.count("собирает пакет из исходников") == 1
