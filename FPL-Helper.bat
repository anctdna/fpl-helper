@echo off
rem FPL Helper - one-click launcher for Windows.
rem
rem IMPORTANT: keep this file ASCII-only and saved with CRLF line endings.
rem cmd.exe reads .bat files byte by byte in the OEM code page, so UTF-8 text
rem and Unix line endings make it execute fragments of lines as commands.
setlocal
chcp 65001 >nul 2>nul
cd /d "%~dp0"
title FPL Helper

set "PYTHON="
set "LAUNCHER=%~dp0launch.py"

rem 1) the official Python launcher
py -3 -c "import sys" >nul 2>nul
if not errorlevel 1 if not defined PYTHON set "PYTHON=py -3"

rem 2) python on PATH; the Microsoft Store stub fails the probe and is skipped
python -c "import sys" >nul 2>nul
if not errorlevel 1 if not defined PYTHON set "PYTHON=python"

rem 3) an already prepared project environment
".venv\Scripts\python.exe" -c "import sys" >nul 2>nul
if not errorlevel 1 if not defined PYTHON set "PYTHON=.venv\Scripts\python.exe"

if not defined PYTHON echo.
if not defined PYTHON echo   Python 3.10 or newer was not found.
if not defined PYTHON echo   Install it from https://www.python.org/downloads/
if not defined PYTHON echo   Tick "Add python.exe to PATH" during setup, then run FPL-Helper.bat again.
if not defined PYTHON pause
if not defined PYTHON exit /b 1

%PYTHON% "%LAUNCHER%" %*
if errorlevel 1 echo.
if errorlevel 1 echo   FPL Helper could not start - see the message above.
if errorlevel 1 pause

endlocal
