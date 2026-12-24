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
  [int]$Port = 9229,
  [string]$NodeZip = ''
)

$ErrorActionPreference = 'Continue'
$Root = Split-Path $PSScriptRoot -Parent
$PresetDir = Join-Path $Root "presets\$Preset"
$NodeVersion = 'v26.15.1'
$NodeZipName = 'node-v26.15.1-win-x64.zip'
$NodeSha256 = 'd2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e'
$NodeAssetUrl = "https://github.com/momozhiren/electron-zh-runtime/releases/download/v0.1.2/$NodeZipName"
$NodeFallbackUrl = "https://nodejs.org/dist/$NodeVersion/$NodeZipName"
$NodeDir = Join-Path $Root 'runtime\node'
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

function Find-LocalNode {
  $cached = Get-ChildItem -Path $NodeDir -Recurse -Filter 'node.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cached) { return $cached.FullName }
  return $null
}

# Returns a node.exe path: system node first, then the portable copy in runtime\node,
# and only if neither exists downloads the pinned portable zip (checked by SHA256).
function Ensure-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  foreach ($p in @((Join-Path ${env:ProgramFiles} 'nodejs\node.exe'), '/usr/local/bin/node', '/opt/homebrew/bin/node')) {
    if (Test-Path $p) { return $p }
  }

  $local = Find-LocalNode
  if ($local) { return $local }

  New-Item -ItemType Directory -Force -Path $NodeDir | Out-Null
  $zip = if ($NodeZip -and (Test-Path $NodeZip)) { $NodeZip } else { Join-Path $NodeDir $NodeZipName }

  if (-not $NodeZip -or -not (Test-Path $NodeZip)) {
    Log "node not found; downloading portable Node $NodeVersion (about 40 MB)"
    $ok = $false
    foreach ($url in @($NodeAssetUrl, $NodeFallbackUrl)) {
      try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zip -TimeoutSec 300
        $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLower()
        if ($hash -eq $NodeSha256) { $ok = $true; break }
        Log "checksum mismatch from $url (got $hash)"
      } catch {
        Log "download failed from $url : $($_.Exception.Message)"
      }
    }
    if (-not $ok) { Log 'WARN: could not obtain portable Node; install Node.js manually'; return $null }
  } else {
    $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLower()
    if ($hash -ne $NodeSha256) { Log "WARN: $zip checksum mismatch ($hash)"; return $null }
  }

  try {
    Expand-Archive -LiteralPath $zip -DestinationPath $NodeDir -Force
  } catch {
    Log "WARN: unzip failed: $($_.Exception.Message)"
    return $null
  }
  $found = Find-LocalNode
  if ($found) { Log "portable Node ready: $found" }
  return $found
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

$node = Ensure-Node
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
