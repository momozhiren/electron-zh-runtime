@echo off
rem Usage: start-app.bat "C:\Path\To\App.exe" [preset] [port]
rem        start-app.bat stop [preset]
setlocal
set APP=%~1
set PRESET=%~2
set PORT=%~3
if /i "%APP%"=="stop" (
  if "%PRESET%"=="" set PRESET=capy
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-app.ps1" -App "stop" -Preset "%PRESET%" -Stop
  exit /b %ERRORLEVEL%
)
if "%APP%"=="" (
  echo Usage: start-app.bat "C:\Path\To\App.exe" [preset] [port]
  echo        start-app.bat stop [preset]
  exit /b 1
)
if "%PRESET%"=="" set PRESET=capy
if "%PORT%"=="" set PORT=9229
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-app.ps1" -App "%APP%" -Preset "%PRESET%" -Port %PORT%
