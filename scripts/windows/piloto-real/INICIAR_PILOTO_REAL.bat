@echo off
setlocal DisableDelayedExpansion
set "pilot_runner=%~dp0..\scripts\windows\piloto_real.cmd"
if not exist "%pilot_runner%" goto missing
for %%A in (start import stop reset) do if /i "%~1"=="%%A" goto command
call "%pilot_runner%" start %*
set "pilot_result=%errorlevel%"
if not "%pilot_result%"=="0" if "%~1"=="" pause
exit /b %pilot_result%

:command
call "%pilot_runner%" %*
exit /b %errorlevel%

:missing
echo Actualiza MasterLogistica y coloca esta carpeta junto a backend y frontend.
pause
exit /b 1
