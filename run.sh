#!/usr/bin/env bash
# FPL Helper — запуск из терминала. Тот же лаунчер, что и при двойном клике.
set -euo pipefail
cd "$(dirname "$0")"
exec python3 launch.py "$@"
