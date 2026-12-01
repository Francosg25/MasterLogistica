@echo off
setlocal
call "%~dp0..\local.cmd" status %*
set "local_result=%ERRORLEVEL%"
pause
exit /b %local_result%
