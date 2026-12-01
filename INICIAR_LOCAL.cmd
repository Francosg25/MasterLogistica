@echo off
setlocal DisableDelayedExpansion
set "local_runner=%~dp0scripts\local.cmd"
if "%~1"=="" goto menu
for %%A in (start stop status logs) do if /i "%~1"=="%%A" goto command
call "%local_runner%" start %*
exit /b %errorlevel%

:command
call "%local_runner%" %*
exit /b %errorlevel%

:menu
echo.
echo MasterLogistica
echo  1. Abrir aplicacion local
echo  2. Detener sesion local
echo  3. Ver estado
echo  4. Ver logs
echo  5. Preparar paquete de entrega
echo  0. Salir
choice /n /c 123450 /m "Selecciona una opcion: "
if errorlevel 255 exit /b 1
if errorlevel 6 exit /b 0
if errorlevel 5 goto release
if errorlevel 4 goto logs
if errorlevel 3 goto status
if errorlevel 2 goto stop
if errorlevel 1 goto start
exit /b 1

:release
call "%~dp0scripts\windows\PREPARAR_ENTREGA.cmd"
goto back

:logs
call "%local_runner%" logs
goto back

:status
call "%local_runner%" status
goto back

:stop
call "%local_runner%" stop
goto back

:start
call "%local_runner%" start

:back
echo.
pause
goto menu
