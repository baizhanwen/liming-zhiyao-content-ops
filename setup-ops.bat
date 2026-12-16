@echo off
setlocal
cd /d "%~dp0program"
if errorlevel 1 exit /b 1
echo [Liming] Issue a one-time invitation for the local read-only operator liming.ops.
echo [Liming] Existing accounts will not be overwritten. Keep this code private.
node server\ops\account.mjs --local invite liming.ops
pause
