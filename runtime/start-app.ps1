# Start a target Electron app with the Chinese translation layer attached.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\runtime\start-app.ps1 -Preset capy
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\runtime\start-app.ps1 `
#       -App "C:\Path\To\App.exe" -Preset capy [-Port 9229]
#
# -App and -Port are optional: the preset's own preset.json supplies the exe
# ($env:LOCALAPPDATA and friends are expanded) and the starting port.
# The app is restarted with a localhost-only DevTools port, then the injector is
# started in the background. Nothing is written inside the app's install folder.
param(
  [string]$App = '',
  [string]$Preset = 'capy',
  [int]$Port = 0,
  [string]$NodeZip = '',
  [switch]$Stop,
  [switch]$Shortcut,
  [switch]$Install,
  [switch]$Uninstall,
  [switch]$NoInstall,
  [string]$ShortcutDir = ''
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
# inject.mjs uses the global WebSocket API, stable from Node 22.
$MinNodeMajor = 22
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Log([string]$m) {
  $line = "{0}  {1}" -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $m
  Add-Content -Path $Log -Value $line -Encoding UTF8
  Write-Host $line
}

$PresetFile = Join-Path $PresetDir 'preset.json'
$Cfg = $null
if (Test-Path $PresetFile) {
  try { $Cfg = Get-Content -LiteralPath $PresetFile -Raw -Encoding UTF8 | ConvertFrom-Json }
  catch { Log "WARN: preset.json is not valid JSON: $($_.Exception.Message)" }
}

function PortOpen([int]$p) {
  $c = $null
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    if (-not $c.ConnectAsync('127.0.0.1', $p).Wait(500)) { return $false }
    return $c.Connected
  } catch { return $false } finally { if ($c) { try { $c.Close() } catch {} } }
}

# Owner pid of whatever is listening on the port, 0 when nothing is.
function PortOwner([int]$p) {
  try {
    $c = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue |
      Select-Object -First 1
    if ($c) { return [int]$c.OwningProcess }
  } catch {}
  return 0
}

# First free port at or above $start. A port held by another program is skipped
# rather than reused, so the injector can never attach to a foreign browser.
function Find-FreePort([int]$start, [int]$span = 50) {
  for ($p = $start; $p -lt ($start + $span); $p++) {
    if (-not (PortOpen $p)) { return $p }
  }
  return 0
}

# True when the listening process is the target app (or one of its children).
function PortOwnedByApp([int]$p, [string]$name) {
  $owner = PortOwner $p
  if ($owner -eq 0) { return $false }
  try {
    $proc = Get-Process -Id $owner -ErrorAction SilentlyContinue
    if (-not $proc) { return $false }
    if ($proc.ProcessName -eq $name) { return $true }
    # Electron helpers keep the parent's name; walk up once before giving up.
    $parentId = (Get-CimInstance Win32_Process -Filter "ProcessId=$owner" -ErrorAction SilentlyContinue).ParentProcessId
    if ($parentId) {
      $parent = Get-Process -Id $parentId -ErrorAction SilentlyContinue
      if ($parent -and $parent.ProcessName -eq $name) { return $true }
    }
  } catch {}
  return $false
}

function Find-LocalNode {
  $cached = Get-ChildItem -Path $NodeDir -Recurse -Filter 'node.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cached) { return $cached.FullName }
  return $null
}

# Major version of a node.exe, 0 when it cannot be read.
function Node-Major([string]$exe) {
  try {
    $v = & $exe -p 'process.versions.node' 2>$null
    if ($v) { return [int](([string]$v).Trim().Split('.')[0]) }
  } catch {}
  return 0
}

# A node.exe is usable only when it is new enough for inject.mjs.
function Usable-Node([string]$exe) {
  if (-not $exe) { return $false }
  $maj = Node-Major $exe
  if ($maj -ge $MinNodeMajor) { return $true }
  if ($maj -gt 0) { Log "skipping node $maj at $exe (need >= $MinNodeMajor)" }
  return $false
}

# Returns a node.exe path that is new enough for inject.mjs: system node first,
# then the portable copy in runtime\node, and only if neither qualifies downloads
# the pinned portable zip (checked by SHA256).
function Ensure-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and (Usable-Node $cmd.Source)) { return $cmd.Source }
  foreach ($p in @((Join-Path ${env:ProgramFiles} 'nodejs\node.exe'))) {
    if ((Test-Path $p) -and (Usable-Node $p)) { return $p }
  }

  $local = Find-LocalNode
  if ($local -and (Usable-Node $local)) { return $local }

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
  if ($found -and (Usable-Node $found)) {
    Log "portable Node ready: $found"
    return $found
  }
  Log 'WARN: portable Node did not pass the version check'
  return $null
}

$inj = Join-Path $Root 'runtime\inject.mjs'
$bat = Join-Path $Root 'runtime\start-app.bat'
$linkName = if ($Cfg -and $Cfg.name) { "$($Cfg.name) 中文版.lnk" } else { "$Preset 中文版.lnk" }

# wscript.exe is a GUI program, so a shortcut pointing at it never flashes a
# console window; powershell.exe is a console program and its -WindowStyle
# Hidden only hides the window after it has already appeared.
$Wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$Vbs = Join-Path $Root 'runtime\start-app.vbs'
if (Test-Path $Vbs) {
  $WrapperTarget = $Wscript
  $WrapperArgs = "`"$Vbs`" -Preset $Preset"
} else {
  $WrapperTarget = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $WrapperArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`" -Preset $Preset"
}

# A desktop shortcut that calls this launcher for the same preset, so the daily
# double-click does not go through a shell.
function New-Shortcut([string]$Path) {
  try {
    $shell = New-Object -ComObject WScript.Shell
    $lnk = $shell.CreateShortcut($Path)
    $lnk.TargetPath = $WrapperTarget
    $lnk.Arguments = $WrapperArgs
    $lnk.IconLocation = "$App,0"
    $lnk.WorkingDirectory = $Root
    $lnk.WindowStyle = 1
    $lnk.Save()
    return $true
  } catch {
    Log "WARN: cannot create shortcut $Path : $($_.Exception.Message)"
    return $false
  }
}

if ($Shortcut) {
  $desk = [Environment]::GetFolderPath('Desktop')
  $lnkPath = Join-Path $desk $linkName
  if (New-Shortcut $lnkPath) { Log "shortcut created: $lnkPath" }
  exit 0
}

$BackupFile = Join-Path $LogDir 'shortcut-backup.tsv'

# Folders whose shortcuts launch the app: desktop, Start Menu and taskbar pins.
function Lnk-Dirs {
  if ($ShortcutDir) { return @($ShortcutDir) }
  $out = @()
  $candidates = @(
    [Environment]::GetFolderPath('Desktop'),
    [Environment]::GetFolderPath('Programs'),
    (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar')
  )
  foreach ($d in $candidates) {
    if ($d -and (Test-Path $d)) { $out += $d }
  }
  return $out
}

# .lnk files that currently start the app directly.
function Find-AppShortcuts {
  $shell = New-Object -ComObject WScript.Shell
  $hits = @()
  foreach ($d in Lnk-Dirs) {
    foreach ($f in @(Get-ChildItem -LiteralPath $d -Filter *.lnk -Recurse -ErrorAction SilentlyContinue)) {
      try {
        if ($shell.CreateShortcut($f.FullName).TargetPath.Trim() -ieq $App) { $hits += $f.FullName }
      } catch {}
    }
  }
  return $hits
}

# Point every shortcut that launches the app at this launcher, so a normal
# double-click starts the translated build. The icon and the shortcut name stay
# as they were; the original target is recorded so -Uninstall can put it back.
function Install-Redirect {
  $shell = New-Object -ComObject WScript.Shell
  $hits = @(Find-AppShortcuts)
  if ($hits.Count -eq 0) {
    $dir = if ($ShortcutDir) { $ShortcutDir } else { [Environment]::GetFolderPath('Desktop') }
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $name = if ($Cfg -and $Cfg.name) { [string]$Cfg.name } else { $AppName }
    $path = Join-Path $dir "$name.lnk"
    $l = $shell.CreateShortcut($path)
    $l.TargetPath = $WrapperTarget
    $l.Arguments = $WrapperArgs
    $l.IconLocation = "$App,0"
    $l.WorkingDirectory = $Root
    $l.Save()
    Log "shortcut created: $path (starts the translated build)"
    return $true
  }
  $known = @{}
  if (Test-Path $BackupFile) {
    foreach ($line in Get-Content -LiteralPath $BackupFile -ErrorAction SilentlyContinue) {
      if ($line) { $known[($line -split "`t")[0]] = $true }
    }
  }
  foreach ($f in $hits) {
    $l = $shell.CreateShortcut($f)
    if ($l.TargetPath.Trim() -ine $App) { continue }
    if (-not $known.ContainsKey($f)) {
      Add-Content -LiteralPath $BackupFile -Value ("{0}`t{1}`t{2}" -f $f, $l.TargetPath, $l.Arguments) -Encoding UTF8
    }
    $l.TargetPath = $WrapperTarget
    $l.Arguments = $WrapperArgs
    $l.IconLocation = "$App,0"
    $l.WorkingDirectory = $Root
    $l.Save()
    Log "shortcut redirected: $f"
  }
  return $true
}

# Undo Install-Redirect from the recorded original targets.
function Uninstall-Redirect {
  if (-not (Test-Path $BackupFile)) { Log 'uninstall: no recorded shortcuts'; return $true }
  $shell = New-Object -ComObject WScript.Shell
  foreach ($line in Get-Content -LiteralPath $BackupFile -ErrorAction SilentlyContinue) {
    $p = $line -split "`t"
    if ($p.Count -lt 2) { continue }
    try {
      $l = $shell.CreateShortcut($p[0])
      $l.TargetPath = $p[1]
      $l.Arguments = if ($p.Count -ge 3) { $p[2] } else { '' }
      $l.Save()
      Log "shortcut restored: $($p[0])"
    } catch { Log "uninstall: could not restore $($p[0]): $($_.Exception.Message)" }
  }
  Remove-Item -LiteralPath $BackupFile -ErrorAction SilentlyContinue
  return $true
}

if ($Uninstall) {
  Uninstall-Redirect | Out-Null
  Log 'uninstalled'
  exit 0
}

# -Stop: hand the shutdown to inject.mjs, which owns the pid file. Checked before
# the app path so `start-app.bat stop` does not need a real exe.
if ($Stop) {
  $node = Ensure-Node
  if (-not $node) { Log 'ABORT: no usable node.exe, cannot stop the injector'; exit 1 }
  $env:APP_ZH_HOME = $PresetDir
  & $node $inj --stop
  Log 'stop requested'
  exit 0
}

if ($Port -le 0) {
  $Port = 9229
  if ($Cfg -and $Cfg.port) {
    try { $Port = [int]$Cfg.port } catch { Log 'WARN: preset.json port is not a number, using 9229' }
  }
}

if (-not $App) {
  if (-not (Test-Path $PresetFile)) {
    Log "ABORT: no app given and $PresetFile does not exist"
    Log "ABORT: pass -App <path to the app exe> or add presets\$Preset\preset.json"
    exit 1
  }
  if (-not $Cfg -or -not $Cfg.app) {
    Log "ABORT: $PresetFile has no app field; pass -App <path to the app exe>"
    exit 1
  }
  $App = [Environment]::ExpandEnvironmentVariables([string]$Cfg.app)
  Log "app from preset '$Preset': $App"
}

if (-not (Test-Path $App)) { Log "ABORT: app not found: $App"; exit 1 }
$AppName = [System.IO.Path]::GetFileNameWithoutExtension($App)

if ($Install) {
  Install-Redirect | Out-Null
  Log 'installed'
  exit 0
}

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

# Never reuse a port that something else already holds: the injector would
# attach to that program instead of the target app.
$Port = Find-FreePort $Port
if ($Port -eq 0) { Log 'ABORT: no free debug port in range'; exit 1 }

$ready = $false
for ($attempt = 1; $attempt -le 3 -and -not $ready; $attempt++) {
  Log "starting $AppName with remote debugging on port $Port (attempt $attempt)"
  Start-Process -FilePath $App -ArgumentList "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=$Port" -WorkingDirectory (Split-Path $App)
  $opened = $false
  for ($i = 0; $i -lt 40; $i++) {
    if (PortOpen $Port) { $opened = $true; break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $opened) {
    Log "attempt $attempt - port $Port stayed closed"
    Stop-App
    continue
  }
  # The port is up, but it has to be our app that owns it.
  if (PortOwnedByApp $Port $AppName) {
    $ready = $true
  } else {
    $owner = PortOwner $Port
    Log "attempt $attempt - port $Port is held by pid $owner, not $AppName; refusing to inject"
    Stop-App
    $Port = Find-FreePort ($Port + 1)
    if ($Port -eq 0) { Log 'ABORT: no free debug port in range'; exit 1 }
  }
}

if (-not $ready) { Log 'WARN: debug port never opened; the app runs untranslated'; exit 1 }
Log "debug port is open on $Port and owned by $AppName"

$node = Ensure-Node
if (-not $node) { Log "WARN: no node.exe >= $MinNodeMajor, cannot start the injector"; exit 1 }

# An injector from a previous run may still be attached to an old port; it is
# stopped so the new one starts clean.
if (Test-Path $PidFile) {
  $oldPid = (Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($oldPid) {
    $proc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -eq 'node') {
      Log "stopping previous injector (pid $oldPid)"
      $env:APP_ZH_HOME = $PresetDir
      & $node $inj --stop | Out-Null
      Start-Sleep -Seconds 1
    }
  }
}

$env:APP_ZH_PORT = "$Port"
$env:APP_ZH_HOME = $PresetDir
$p = Start-Process -FilePath $node -ArgumentList "`"$inj`"" -WindowStyle Hidden -PassThru
Set-Content -LiteralPath $PidFile -Value $p.Id -Encoding ASCII
Log "injector started (pid $($p.Id), port $Port, preset $Preset)"

Start-Sleep -Seconds 10
try {
  $env:APP_ZH_PORT = "$Port"
  $env:APP_ZH_HOME = $PresetDir
  & $node $inj --verify | Out-Null
  Log 'verification written to logs/verify.json'
} catch { Log "verify failed: $($_.Exception.Message)" }

# After a successful launch the desktop / Start Menu shortcuts for the app are
# redirected here, so the next double-click on the app icon starts the
# translated build without going through this script by hand.
if (-not $NoInstall) {
  try { Install-Redirect | Out-Null } catch { Log "WARN: could not redirect shortcuts: $($_.Exception.Message)" }
}

Log 'done'
