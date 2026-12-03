@echo off
setlocal
cd /d "%~dp0"
node --env-file-if-exists=.env.worker src/worker.js
set "result=%ERRORLEVEL%"
echo(
pause
exit /b %result%
