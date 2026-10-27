#!/usr/bin/env bash
# FPL Helper — one-command launch.
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PORT:-8000}"

if [ ! -x ".venv/bin/python" ]; then
  echo "▶ Создаю виртуальное окружение…"
  python3 -m venv .venv
fi

if ! .venv/bin/python -c "import fastapi, scipy, pandas, uvicorn" >/dev/null 2>&1; then
  echo "▶ Устанавливаю зависимости (первый запуск, ~20 секунд)…"
  .venv/bin/pip install --quiet --upgrade pip
  .venv/bin/pip install --quiet -r requirements.txt
fi

echo "▶ FPL Helper: http://localhost:${PORT}"
exec .venv/bin/python -m uvicorn app.main:app --host 0.0.0.0 --port "$PORT"
