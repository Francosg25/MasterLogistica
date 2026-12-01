@echo off
setlocal DisableDelayedExpansion
set "pilot_runner=%~dp0..\scripts\windows\piloto_real.cmd"
if not exist "%pilot_runner%" goto missing
if "%~1"=="" goto menu
for %%A in (start import stop reset) do if /i "%~1"=="%%A" goto command
call "%pilot_runner%" start %*
exit /b %errorlevel%

:command
call "%pilot_runner%" %*
exit /b %errorlevel%

:menu
echo.
echo Piloto MasterLogistica Real
echo  1. Abrir prueba
echo  2. Importar masters desde Excel
echo  3. Detener piloto
echo  4. Borrar datos del piloto
echo  0. Salir
choice /n /c 12340 /m "Selecciona una opcion: "
if errorlevel 255 exit /b 1
if errorlevel 5 exit /b 0
if errorlevel 4 goto reset
if errorlevel 3 goto stop
if errorlevel 2 goto import
if errorlevel 1 goto start
exit /b 1

:reset
call "%pilot_runner%" reset
goto back

:stop
call "%pilot_runner%" stop
goto back

:import
call "%pilot_runner%" import
goto back

:start
call "%pilot_runner%" start

:back
echo.
pause
goto menu

:missing
echo Actualiza MasterLogistica y coloca esta carpeta junto a backend y frontend.
pause
exit /b 1
