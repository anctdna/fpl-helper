@echo off
rem FPL Helper - двойной клик запускает сервер и открывает браузер.
chcp 65001 >nul 2>nul
cd /d "%~dp0"
title FPL Helper

set "PYTHON="
where py >nul 2>nul && set "PYTHON=py -3"
if not defined PYTHON (where python >nul 2>nul && set "PYTHON=python")
if not defined PYTHON (
  echo.
  echo Python не найден.
  echo Установите Python 3.10 или новее с https://www.python.org/downloads/
  echo и запустите этот файл снова.
  echo.
  pause
  exit /b 1
)

%PYTHON% launch.py %*
if errorlevel 1 (
  echo.
  echo Не удалось запустить FPL Helper. Текст ошибки выше.
  pause
)
