"""The launcher must stay usable even before the venv exists."""

import socket
import subprocess
import sys
from pathlib import Path

import launch

ROOT = Path(__file__).resolve().parent.parent


def test_launcher_check_runs_with_system_python():
    result = subprocess.run(
        [sys.executable, str(ROOT / "launch.py"), "--check"],
        capture_output=True, text=True, timeout=120,
    )
    assert result.returncode == 0, result.stderr
    assert "Virtualenv" in result.stdout
    assert "Адрес по умолчанию" in result.stdout


def test_port_helpers_report_a_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        busy = sock.getsockname()[1]
        sock.listen(1)
        assert launch.port_is_free(busy) is False
        port, running = launch.resolve_port(busy)
        assert port != busy
        assert running is False


def test_health_probe_matches_our_api():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        free = sock.getsockname()[1]
    assert launch.is_our_server(free) is False


def test_double_click_entry_points_exist():
    for name in ("FPL-Helper.bat", "FPL-Helper.command", "FPL-Helper.desktop", "run.sh"):
        assert (ROOT / name).exists(), name
    assert (ROOT / "launch.py").exists()


def test_run_sh_uses_the_launcher():
    text = (ROOT / "run.sh").read_text(encoding="utf-8")
    assert "launch.py" in text


def test_windows_launcher_handles_missing_python():
    """The .bat must explain what to install and keep the window open."""
    text = (ROOT / "FPL-Helper.bat").read_text(encoding="ascii")
    assert "python" in text.lower()
    assert "pause" in text.lower()
    assert "launch.py" in text
    assert "python.org" in text


def test_windows_launcher_is_pure_ascii():
    """cmd.exe decodes .bat files in the OEM code page.

    Cyrillic text made it run fragments of lines as commands
    ("'Не' is not recognized as an internal or external command").
    """
    data = (ROOT / "FPL-Helper.bat").read_bytes()
    bad = [(index, byte) for index, byte in enumerate(data) if byte > 127]
    assert not bad, f"не-ASCII байты в FPL-Helper.bat: {bad[:5]}"


def test_windows_launcher_uses_crlf():
    """LF-only .bat files make cmd.exe jump to the middle of a line."""
    data = (ROOT / "FPL-Helper.bat").read_bytes()
    assert data.count(b"\r\n") == data.count(b"\n") > 0


def test_windows_launcher_avoids_labels_and_blocks():
    """Keep the batch linear: no goto targets and no multi-line ( ... ) blocks."""
    text = (ROOT / "FPL-Helper.bat").read_text(encoding="ascii")
    assert "goto" not in text.lower()
    for line in text.splitlines():
        assert not line.rstrip().endswith("("), line


def test_gitattributes_pins_batch_to_crlf():
    text = (ROOT / ".gitattributes").read_text(encoding="utf-8")
    assert "*.bat" in text
    assert "eol=crlf" in text


def test_launcher_reports_a_healthy_shortcut(tmp_path, monkeypatch):
    assert launch.launcher_problems() == []


def test_launcher_flags_broken_shortcut(tmp_path, monkeypatch):
    broken = tmp_path / "FPL-Helper.bat"
    broken.write_bytes("@echo off\r\necho Привет\r\n".encode("utf-8"))
    monkeypatch.setattr(launch, "ROOT", tmp_path)
    problems = launch.launcher_problems()
    assert any("ASCII" in problem for problem in problems)

    broken.write_bytes(b"@echo off\necho lf only\n")
    problems = launch.launcher_problems()
    assert any("CRLF" in problem for problem in problems)


def test_console_preparation_is_safe_to_call_repeatedly():
    launch.prepare_console()
    launch.prepare_console()
    assert True


def test_launcher_check_reports_python_and_shortcut():
    result = subprocess.run(
        [sys.executable, str(ROOT / "launch.py"), "--check"],
        capture_output=True, text=True, timeout=120,
    )
    assert result.returncode == 0, result.stderr
    assert "Текущий Python" in result.stdout
    assert "Ярлык Windows" in result.stdout
