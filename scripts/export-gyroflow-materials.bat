@echo off
setlocal
if "%~1"=="" (
  echo Drag one or more .insv or .osv files onto this script.
  pause
  exit /b 1
)
bun "%~dp0export-gyroflow-materials.mjs" %*
set "status=%errorlevel%"
echo.
if not "%status%"=="0" echo Conversion failed with exit code %status%.
pause
exit /b %status%
