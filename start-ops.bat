@echo off
setlocal
cd /d "%~dp0program"
if errorlevel 1 exit /b 1
if not defined LIMING_OPS_PORT set "LIMING_OPS_PORT=3100"
echo [Liming] Private operations: http://127.0.0.1:%LIMING_OPS_PORT%/
echo [Liming] Keep this window open. Press Ctrl+C to stop this console.
node server\ops\start.mjs --local
if errorlevel 1 pause
