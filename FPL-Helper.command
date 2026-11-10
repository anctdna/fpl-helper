#!/bin/bash
# FPL Helper — двойной клик в Finder запускает сервер и открывает браузер.
cd "$(dirname "$0")" || exit 1
if command -v python3 >/dev/null 2>&1; then
  exec python3 launch.py "$@"
fi
osascript -e 'display alert "Python 3 не найден" message "Установите Python 3.10+ с python.org и запустите файл снова."' 2>/dev/null \
  || echo "Python 3 не найден. Установите его с https://www.python.org/downloads/"
read -r -p "Нажмите Enter, чтобы закрыть…" _
