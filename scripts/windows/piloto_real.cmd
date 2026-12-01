@echo off
setlocal DisableDelayedExpansion
pushd "%~dp0..\.." || exit /b 1
where py >nul 2>nul
if errorlevel 1 goto use_python
py -3 scripts\piloto_real.py %*
goto finished

:use_python
python scripts\piloto_real.py %*

:finished
set "pilot_result=%errorlevel%"
popd
exit /b %pilot_result%
