@echo off
setlocal
cd /d "%~dp0program"
if errorlevel 1 exit /b 1
echo [Liming] Local development only. For a server, use the SSH operations command.
echo [Liming] Start start-ops.bat first. Keep the one-time link private.
node server\ops\account.mjs --local open
pause
