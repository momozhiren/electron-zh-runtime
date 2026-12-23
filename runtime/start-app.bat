@echo off
rem Usage: start-app.bat "C:\Path\To\App.exe" [preset] [port]
setlocal
set APP=%~1
set PRESET=%~2
set PORT=%~3
if "%APP%"=="" (
  echo Usage: start-app.bat "C:\Path\To\App.exe" [preset] [port]
  exit /b 1
)
if "%PRESET%"=="" set PRESET=capy
if "%PORT%"=="" set PORT=9229
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-app.ps1" -App "%APP%" -Preset "%PRESET%" -Port %PORT%
