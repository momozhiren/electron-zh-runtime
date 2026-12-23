# Start a target Electron app with the Chinese translation layer attached.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\runtime\start-app.ps1 `
#       -App "C:\Path\To\App.exe" -Preset capy [-Port 9229]
#
# The app is restarted with a localhost-only DevTools port, then the injector is
# started in the background. Nothing is written inside the app's install folder.
param(
  [Parameter(Mandatory = $true)][string]$App,
  [string]$Preset = 'capy',
  [int]$Port = 9229
)

$ErrorActionPreference = 'Continue'
$Root = Split-Path $PSScriptRoot -Parent
$PresetDir = Join-Path $Root "presets\$Preset"
$LogDir = Join-Path $PresetDir 'logs'
$Log = Join-Path $LogDir 'launch.log'
$PidFile = Join-Path $LogDir 'injector.pid'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Log([string]$m) {
  $line = "{0}  {1}" -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $m
  Add-Content -Path $Log -Value $line -Encoding UTF8
  Write-Host $line
}

function PortOpen([int]$p) {
  $c = $null
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    if (-not $c.ConnectAsync('127.0.0.1', $p).Wait(500)) { return $false }
    return $c.Connected
  } catch { return $false } finally { if ($c) { try { $c.Close() } catch {} } }
}

function Resolve-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  foreach ($p in @((Join-Path ${env:ProgramFiles} 'nodejs\node.exe'), '/usr/local/bin/node', '/opt/homebrew/bin/node')) {
    if (Test-Path $p) { return $p }
  }
  return $null
}

if (-not (Test-Path $App)) { Log "ABORT: app not found: $App"; exit 1 }
$AppName = [System.IO.Path]::GetFileNameWithoutExtension($App)

function Stop-App {
  $procs = @(Get-Process -Name $AppName -ErrorAction SilentlyContinue)
  if ($procs.Count -eq 0) { return }
  Log "closing $($procs.Count) running $AppName process(es)"
  foreach ($p in $procs) { try { $null = $p.CloseMainWindow() } catch {} }
  Start-Sleep -Seconds 3
  foreach ($p in @(Get-Process -Name $AppName -ErrorAction SilentlyContinue)) {
    try { Stop-Process -Id $p.Id -Force -ErrorAction Stop } catch {}
  }
  for ($i = 0; $i -lt 40; $i++) {
    if (-not (Get-Process -Name $AppName -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 500
  }
  for ($i = 0; $i -lt 30; $i++) {
    if (-not (PortOpen $Port)) { break }
    Start-Sleep -Milliseconds 500
  }
}

Stop-App

$ready = $false
for ($attempt = 1; $attempt -le 3 -and -not $ready; $attempt++) {
  Log "starting $AppName with remote debugging on port $Port (attempt $attempt)"
  Start-Process -FilePath $App -ArgumentList "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=$Port" -WorkingDirectory (Split-Path $App)
  for ($i = 0; $i -lt 40; $i++) {
    if (PortOpen $Port) { $ready = $true; break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $ready) { Log "attempt $attempt - port $Port stayed closed"; Stop-App }
}

if (-not $ready) { Log 'WARN: debug port never opened; the app runs untranslated'; exit 1 }
Log 'debug port is open'

$node = Resolve-Node
if (-not $node) { Log 'WARN: node.exe not found, cannot start the injector'; exit 1 }

$alive = $false
if (Test-Path $PidFile) {
  $oldPid = (Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($oldPid) {
    $proc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -eq 'node') { $alive = $true; Log "injector already running (pid $oldPid)" }
  }
}
if (-not $alive) {
  $env:APP_ZH_PORT = "$Port"
  $env:APP_ZH_HOME = $PresetDir
  $inj = Join-Path $Root 'runtime\inject.mjs'
  $p = Start-Process -FilePath $node -ArgumentList "`"$inj`"" -WindowStyle Hidden -PassThru
  Set-Content -LiteralPath $PidFile -Value $p.Id -Encoding ASCII
  Log "injector started (pid $($p.Id), port $Port, preset $Preset)"
}

Start-Sleep -Seconds 10
try {
  $env:APP_ZH_PORT = "$Port"
  $env:APP_ZH_HOME = $PresetDir
  & $node (Join-Path $Root 'runtime\inject.mjs') --verify | Out-Null
  Log 'verification written to logs/verify.json'
} catch { Log "verify failed: $($_.Exception.Message)" }

Log 'done'
