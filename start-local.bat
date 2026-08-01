@echo off
setlocal
cd /d "%~dp0"

echo Starting local preview server...
start "YN Local Preview Server" /min python serve-local.py
timeout /t 1 /nobreak >nul
start "" http://localhost:4173/index.html

echo.
echo Local preview: http://localhost:4173/index.html
echo Close the local preview server window when you are finished.
pause
