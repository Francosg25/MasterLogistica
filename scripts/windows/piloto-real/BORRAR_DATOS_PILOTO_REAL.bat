@echo off
setlocal DisableDelayedExpansion
set "pilot_runner=%~dp0..\scripts\windows\piloto_real.cmd"
if not exist "%pilot_runner%" (
    echo Actualiza MasterLogistica y coloca esta carpeta junto a backend y frontend.
    pause
    exit /b 1
)
call "%pilot_runner%" reset
set "pilot_result=%errorlevel%"
pause
exit /b %pilot_result%
