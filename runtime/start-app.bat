@echo off
rem Usage: start-app.bat [preset] [port]
rem        start-app.bat "C:\Path\To\App.exe" [preset]
rem        start-app.bat stop [preset]
rem        start-app.bat install [preset]      redirect the app's own shortcuts here, then
rem        start-app.bat uninstall [preset]    (install is also done after a successful launch)
rem        start-app.bat shortcut [preset]     create a separate "中文版" shortcut instead
rem The app path and port default to presets\<preset>\preset.json.
setlocal
set A1=%~1
set A2=%~2
set PRESET=capy
set PS=powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-app.ps1"

if "%A1%"=="" (
  %PS% -Preset capy
  exit /b %ERRORLEVEL%
)

if /i "%A1%"=="stop" (
  if not "%A2%"=="" set PRESET=%A2%
  %PS% -Preset "%PRESET%" -Stop
  exit /b %ERRORLEVEL%
)

if /i "%A1%"=="shortcut" (
  if not "%A2%"=="" set PRESET=%A2%
  %PS% -Preset "%PRESET%" -Shortcut
  exit /b %ERRORLEVEL%
)

if /i "%A1%"=="install" (
  if not "%A2%"=="" set PRESET=%A2%
  %PS% -Preset "%PRESET%" -Install
  exit /b %ERRORLEVEL%
)

if /i "%A1%"=="uninstall" (
  if not "%A2%"=="" set PRESET=%A2%
  %PS% -Preset "%PRESET%" -Uninstall
  exit /b %ERRORLEVEL%
)

if /i "%~x1"==".exe" (
  if not "%A2%"=="" set PRESET=%A2%
  %PS% -App "%A1%" -Preset "%PRESET%"
  exit /b %ERRORLEVEL%
)

set PRESET=%A1%
if "%A2%"=="" (
  %PS% -Preset "%PRESET%"
) else (
  %PS% -Preset "%PRESET%" -Port %A2%
)
exit /b %ERRORLEVEL%
