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
    text = (ROOT / "FPL-Helper.bat").read_text(encoding="utf-8")
    assert "python" in text.lower()
    assert "pause" in text.lower()
    assert "launch.py" in text
