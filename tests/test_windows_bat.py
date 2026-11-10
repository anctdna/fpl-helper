"""Windows launcher: parse the .bat the way cmd.exe would and check the branches.

The batch file cannot be executed on Linux, but the small subset it uses
(``set``, ``if [not] defined``, ``if [not] errorlevel``, ``echo``, ``pause``,
``exit /b`` and one command per line) is easy to emulate — and that is exactly
the logic that decides which Python starts the app.
"""
from __future__ import annotations

import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
BATCH = ROOT / "FPL-Helper.bat"


class BatchRun:
    def __init__(self, env, messages, paused, exit_code, launched):
        self.env = env
        self.messages = messages
        self.paused = paused
        self.exit_code = exit_code
        self.launched = launched

    @property
    def python(self):
        return self.env.get("PYTHON")


def run_batch(available: dict[str, bool]) -> BatchRun:
    """Execute FPL-Helper.bat against a fake PATH.

    ``available`` maps a program ("py", "python", ".venv\\Scripts\\python.exe")
    to whether the probe ``-c "import sys"`` would succeed.
    """
    env: dict[str, str] = {}
    messages: list[str] = []
    paused = False
    exit_code = None
    launched = None
    errorlevel = 1

    for raw in BATCH.read_text(encoding="ascii").splitlines():
        line = raw.strip()
        if not line or line.lower().startswith(("@echo", "rem")):
            continue
        if line.lower().startswith(("setlocal", "endlocal", "title ", "chcp ", "cd /d")):
            continue

        # strip a chain of conditions: if not errorlevel 1 if not defined PYTHON ...
        body = line
        allowed = True
        while True:
            match = re.match(
                r"(?i)if\s+(not\s+)?(defined\s+([A-Z_]+)|errorlevel\s+(\d+))\s+(.*)$", body
            )
            if not match:
                break
            if match.group(3):
                truth = match.group(3).upper() in env
            else:
                truth = errorlevel >= int(match.group(4))
            allowed &= (not truth) if match.group(1) else truth
            body = match.group(5)
        if not allowed:
            continue

        assignment = re.fullmatch(r'set "([A-Z_]+)=(.*)"', body, re.I)
        if assignment:
            name, value = assignment.group(1).upper(), assignment.group(2)
            # `set "VAR="` deletes the variable, so `if defined` becomes false
            if value:
                env[name] = value
            else:
                env.pop(name, None)
            continue

        if body.lower().startswith("echo"):
            messages.append(body[4:].lstrip(".").strip())
            continue
        if body.lower() == "pause":
            paused = True
            continue
        if body.lower().startswith("exit /b"):
            exit_code = int(body.split()[-1])
            break
        if body.endswith(">nul 2>nul"):
            program = body[: -len(">nul 2>nul")].strip().split()[0].strip('"')
            errorlevel = 0 if available.get(program) else 9009
            continue
        if body.startswith("%PYTHON%"):
            launched = body.replace("%PYTHON%", env.get("PYTHON", "")).replace(
                "%LAUNCHER%", str(ROOT / "launch.py")
            )
            errorlevel = 0
            continue
        raise AssertionError(f"неизвестная строка в FPL-Helper.bat: {line!r}")

    return BatchRun(env, messages, paused, exit_code, launched)


def test_prefers_the_official_py_launcher():
    run = run_batch({"py": True, "python": True})
    assert run.python == "py -3"
    assert run.launched == f'py -3 "{ROOT / "launch.py"}" %*'


def test_falls_back_to_python_on_path():
    run = run_batch({"py": False, "python": True})
    assert run.python == "python"


def test_falls_back_to_the_existing_project_venv():
    run = run_batch({"py": False, "python": False, ".venv\\Scripts\\python.exe": True})
    assert run.python == ".venv\\Scripts\\python.exe"


def test_store_stub_is_skipped():
    """The Microsoft Store alias fails the probe, so it must not be used."""
    run = run_batch({"py": False, "python": False})
    assert run.python is None
    assert run.paused is True
    assert run.exit_code == 1
    assert any("python.org" in message for message in run.messages)
    assert not run.launched


def test_no_python_gives_actionable_ascii_messages():
    run = run_batch({})
    joined = "\n".join(run.messages)
    assert "Python 3.10 or newer was not found" in joined
    assert "Add python.exe to PATH" in joined
    joined.encode("ascii")  # cmd.exe may only print the console code page


@pytest.mark.parametrize("programs", [
    {"py": True},
    {"python": True},
    {"py": True, "python": False},
])
def test_launcher_is_started_with_args(programs):
    run = run_batch(programs)
    assert run.launched and "launch.py" in run.launched
