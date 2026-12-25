# Start a target Electron app with the Chinese translation layer attached.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\runtime\start-app.ps1 -Preset capy
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\runtime\start-app.ps1 `
#       -App "C:\Path\To\App.exe" -Preset capy [-Port 9229]
#   powershell ... -Shortcut        create a separate "<name> CN" shortcut, original icons untouched
#   powershell ... -Install         point the app's own shortcuts at this launcher
#   powershell ... -Uninstall       undo that from the recorded originals
#   powershell ... -Stop            dispose the page engine and stop the injector
#
# -App and -Port are optional: the preset's own preset.json supplies the exe
# ($env:LOCALAPPDATA and friends are expanded) and the starting port.
# The app is restarted with a localhost-only DevTools port, then the injector is
# started in the background. Nothing is written inside the app's install folder.
#
# This file must stay pure ASCII: Windows PowerShell 5.1 reads a BOM-less .ps1
# with the ANSI code page. User-visible names come from preset.json.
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
  [string]$ShortcutDir = '',
  [int]$CloseWaitSeconds = 8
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
$ActiveFile = Join-Path $LogDir 'active.json'
$StopFile = Join-Path $LogDir 'stop.request'
$VerifyFile = Join-Path $LogDir 'verify.json'
$BackupFile = Join-Path $LogDir 'shortcut-backup.json'
$LegacyBackup = Join-Path $LogDir 'shortcut-backup.tsv'
$ErrorFile = Join-Path $LogDir 'last-error.txt'
# inject.mjs uses the global WebSocket API, stable from Node 22.
$MinNodeMajor = 22
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Log([string]$m) {
  $line = "{0}  {1}" -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $m
  Add-Content -Path $Log -Value $line -Encoding UTF8
  Write-Host $line
}

# Fatal problems have to leave a trace: the launcher usually runs hidden.
function Fail([string]$m) {
  Log "ERROR: $m"
  try { Set-Content -LiteralPath $ErrorFile -Value ("{0}  {1}" -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $m) -Encoding UTF8 } catch {}
  exit 1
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
# preset.json carries the translated shortcut name so this script stays ASCII.
$Suffix = 'CN'
if ($Cfg -and ($Cfg.PSObject.Properties.Name -contains 'shortcutSuffix') -and $Cfg.shortcutSuffix) {
  $Suffix = [string]$Cfg.shortcutSuffix
}
$BaseName = if ($Cfg -and $Cfg.name) { [string]$Cfg.name } else { $Preset }
$linkName = "$BaseName $Suffix.lnk"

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

function Read-ShortcutLog {
  $items = @()
  if (Test-Path $BackupFile) {
    try {
      $raw = Get-Content -LiteralPath $BackupFile -Raw -Encoding UTF8
      if ($raw -and $raw.Trim()) {
        $parsed = $raw | ConvertFrom-Json
        foreach ($x in @($parsed)) { $items += $x }
      }
    } catch { Log "WARN: cannot read $BackupFile : $($_.Exception.Message)" }
  } elseif (Test-Path $LegacyBackup) {
    foreach ($line in Get-Content -LiteralPath $LegacyBackup -ErrorAction SilentlyContinue) {
      if (-not $line) { continue }
      $parts = $line -split "`t"
      if ($parts.Count -lt 2) { continue }
      $items += [pscustomobject]@{
        path = $parts[0]
        target = $parts[1]
        args = if ($parts.Count -ge 3) { $parts[2] } else { '' }
        workingDirectory = ''
        icon = ''
        windowStyle = 1
        description = ''
        createdByTool = $false
      }
    }
  }
  return $items
}

function Write-ShortcutLog($items) {
  $rows = @()
  foreach ($i in @($items)) { $rows += ($i | ConvertTo-Json -Compress -Depth 5) }
  Set-Content -LiteralPath $BackupFile -Value ("[" + ($rows -join ",") + "]") -Encoding UTF8
}

# .lnk files that currently start the app directly.
function Find-DirectShortcuts {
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

# .lnk files that already go through this launcher.
function Find-LauncherShortcuts {
  $shell = New-Object -ComObject WScript.Shell
  $hits = @()
  foreach ($d in Lnk-Dirs) {
    foreach ($f in @(Get-ChildItem -LiteralPath $d -Filter *.lnk -Recurse -ErrorAction SilentlyContinue)) {
      try {
        $l = $shell.CreateShortcut($f.FullName)
        if (-not $l.TargetPath) { continue }
        if ($l.TargetPath.Trim() -ieq $WrapperTarget -and $l.Arguments -like '*start-app.*') { $hits += $f.FullName }
      } catch {}
    }
  }
  return $hits
}

# Point every shortcut that launches the app at this launcher, so a normal
# double-click starts the translated build. Idempotent: a second run only
# reports what is already in place and never creates another icon.
function Install-Redirect {
  $shell = New-Object -ComObject WScript.Shell
  $entries = @(Read-ShortcutLog)
  $direct = @(Find-DirectShortcuts)

  if ($direct.Count -eq 0) {
    $already = @(Find-LauncherShortcuts)
    if ($already.Count -gt 0) {
      Log "shortcuts already point at the launcher ($($already.Count))"
      return $true
    }
    $dir = if ($ShortcutDir) { $ShortcutDir } else { [Environment]::GetFolderPath('Desktop') }
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $path = Join-Path $dir $linkName
    if (Test-Path $path) { $path = Join-Path $dir "$BaseName $Suffix (2).lnk" }
    $l = $shell.CreateShortcut($path)
    $l.TargetPath = $WrapperTarget
    $l.Arguments = $WrapperArgs
    $l.IconLocation = "$App,0"
    $l.WorkingDirectory = $Root
    $l.Save()
    $entries += [pscustomobject]@{
      path = $path; target = ''; args = ''; workingDirectory = ''; icon = "$App,0"
      windowStyle = 1; description = ''; createdByTool = $true
    }
    Write-ShortcutLog $entries
    Log "shortcut created: $path"
    return $true
  }

  foreach ($f in $direct) {
    $l = $shell.CreateShortcut($f)
    $known = $entries | Where-Object { $_.path -eq $f }
    if (-not $known) {
      $entries += [pscustomobject]@{
        path = $f
        target = $l.TargetPath
        args = $l.Arguments
        workingDirectory = $l.WorkingDirectory
        icon = $l.IconLocation
        windowStyle = [int]$l.WindowStyle
        description = $l.Description
        createdByTool = $false
      }
    }
    $l.TargetPath = $WrapperTarget
    $l.Arguments = $WrapperArgs
    $l.IconLocation = "$App,0"
    $l.WorkingDirectory = $Root
    $l.Save()
    Log "shortcut redirected: $f"
  }
  Write-ShortcutLog $entries
  return $true
}

# Undo Install-Redirect from the recorded originals. Shortcuts that have since
# been deleted stay deleted; ones the user repointed by hand are left alone.
function Uninstall-Redirect {
  $entries = @(Read-ShortcutLog)
  if ($entries.Count -eq 0) { Log 'uninstall: no recorded shortcuts'; return $true }
  $shell = New-Object -ComObject WScript.Shell
  $keep = @()
  $failed = 0
  foreach ($e in $entries) {
    $path = [string]$e.path
    if (-not (Test-Path $path)) { Log "uninstall: already gone: $path"; continue }
    if ($e.createdByTool) {
      Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
      Log "uninstall: removed $path"
      continue
    }
    try {
      $l = $shell.CreateShortcut($path)
      if ($l.TargetPath.Trim() -ine $WrapperTarget) { Log "uninstall: not ours any more, leaving $path"; continue }
      $l.TargetPath = [string]$e.target
      $l.Arguments = [string]$e.args
      if ($e.workingDirectory) { $l.WorkingDirectory = [string]$e.workingDirectory }
      if ($e.icon) { $l.IconLocation = [string]$e.icon }
      if ($e.windowStyle) { $l.WindowStyle = [int]$e.windowStyle }
      $l.Description = [string]$e.description
      $l.Save()
      Log "uninstall: restored $path"
    } catch {
      $failed++
      $keep += $e
      Log "uninstall: failed $path : $($_.Exception.Message)"
    }
  }
  Remove-Item -LiteralPath $LegacyBackup -ErrorAction SilentlyContinue
  if ($keep.Count -gt 0) { Write-ShortcutLog $keep } else { Remove-Item -LiteralPath $BackupFile -ErrorAction SilentlyContinue }
  return ($failed -eq 0)
}

# A separate "CN" shortcut that never touches the app's own icons.
function New-Shortcut([string]$Path) {
  try {
    $shell = New-Object -ComObject WScript.Shell
    $lnk = $shell.CreateShortcut($Path)
    $lnk.TargetPath = $WrapperTarget
    $lnk.Arguments = "$WrapperArgs -NoInstall"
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

if ($Uninstall) {
  if (Uninstall-Redirect) { exit 0 } else { exit 1 }
}

# -Stop: ask the running injector to dispose the page engine and exit. Pure
# PowerShell: stopping must work even when no usable Node is installed.
if ($Stop) {
  $want = 0
  if (Test-Path $PidFile) {
    try { $want = [int]((Get-Content -LiteralPath $PidFile -ErrorAction Stop | Select-Object -First 1).Trim()) } catch {}
  }
  if ($want -le 0) { Log 'stop: no injector pid file, nothing to do'; exit 0 }
  if (-not (Get-Process -Id $want -ErrorAction SilentlyContinue)) {
    Log "stop: pid $want is not running, removing stale pid file"
    Remove-Item -LiteralPath $PidFile -ErrorAction SilentlyContinue
    exit 0
  }
  Set-Content -LiteralPath $StopFile -Value $want -Encoding ASCII
  Log "stop: asked pid $want to stop"
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    if (-not (Get-Process -Id $want -ErrorAction SilentlyContinue)) { break }
  }
  if (Get-Process -Id $want -ErrorAction SilentlyContinue) {
    Log "WARN: pid $want still running after 30s"
    exit 1
  }
  Log 'stop: injector stopped and page translation removed (the app and its debug port stay up)'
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

if ($Shortcut) {
  $dir = if ($ShortcutDir) { $ShortcutDir } else { [Environment]::GetFolderPath('Desktop') }
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $lnkPath = Join-Path $dir $linkName
  if (New-Shortcut $lnkPath) {
    Log "shortcut created: $lnkPath (starts the translated build, original icons untouched)"
    exit 0
  }
  exit 1
}

if ($Install) {
  if (Install-Redirect) { Log 'installed'; exit 0 } else { exit 1 }
}

function Stop-App {
  $procs = @(Get-Process -Name $AppName -ErrorAction SilentlyContinue)
  if ($procs.Count -eq 0) { return }
  Log "closing $($procs.Count) running $AppName process(es)"
  foreach ($p in $procs) { try { $null = $p.CloseMainWindow() } catch {} }
  $waited = 0
  while ($waited -lt $CloseWaitSeconds -and (Get-Process -Name $AppName -ErrorAction SilentlyContinue)) {
    Start-Sleep -Seconds 1
    $waited++
  }
  foreach ($p in @(Get-Process -Name $AppName -ErrorAction SilentlyContinue)) {
    try { Stop-Process -Id $p.Id -Force -ErrorAction Stop } catch {}
  }
  for ($i = 0; $i -lt 40; $i++) {
    if (-not (Get-Process -Name $AppName -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 500
  }
  # Only wait for the port if our own app was the one holding it; a port owned
  # by some other program is skipped instead of costing another 15 seconds.
  if ((PortOwner $Port) -and (PortOwnedByApp $Port $AppName)) {
    for ($i = 0; $i -lt 30; $i++) {
      if (-not (PortOpen $Port)) { break }
      Start-Sleep -Milliseconds 500
    }
  }
}

# Get Node before closing the app: a failed download should not leave the user
# with a restarted, untranslated app.
$node = Ensure-Node
if (-not $node) { Fail "no node.exe >= $MinNodeMajor, cannot start the injector" }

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

if (-not $ready) { Fail 'debug port never opened; the app runs untranslated' }
Log "debug port is open on $Port and owned by $AppName"

# An injector from a previous run may still be attached to an old port; it is
# asked to stop so the new one starts clean.
if (Test-Path $PidFile) {
  $oldPid = (Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  if ($oldPid) {
    $proc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -eq 'node') {
      Log "stopping previous injector (pid $oldPid)"
      Set-Content -LiteralPath $StopFile -Value ([string]$oldPid) -Encoding ASCII
      for ($i = 0; $i -lt 20; $i++) {
        if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 500
      }
    }
  }
}

$env:APP_ZH_PORT = "$Port"
$env:APP_ZH_HOME = $PresetDir
$p = Start-Process -FilePath $node -ArgumentList "`"$inj`"" -WindowStyle Hidden -PassThru
Set-Content -LiteralPath $PidFile -Value $p.Id -Encoding ASCII
$state = [ordered]@{
  port = $Port
  preset = $Preset
  app = $App
  injectorPid = $p.Id
  startedAt = (Get-Date).ToString('o')
}
try { Set-Content -LiteralPath $ActiveFile -Value ($state | ConvertTo-Json) -Encoding UTF8 } catch {}
Log "injector started (pid $($p.Id), port $Port, preset $Preset)"

Start-Sleep -Seconds 10
$verified = $false
for ($try = 1; $try -le 3 -and -not $verified; $try++) {
  if ($p.HasExited) { break }
  try {
    $env:APP_ZH_PORT = "$Port"
    $env:APP_ZH_HOME = $PresetDir
    & $node $inj --verify | Out-Null
  } catch { Log "verify failed: $($_.Exception.Message)" }
  if (Test-Path $VerifyFile) {
    try {
      $v = Get-Content -LiteralPath $VerifyFile -Raw -Encoding UTF8 | ConvertFrom-Json
      $okPages = @($v | Where-Object { $_.ok -eq $true })
      if ($okPages.Count -gt 0) { $verified = $true; break }
    } catch {}
  }
  if ($try -lt 3) { Start-Sleep -Seconds 3 }
}

if ($p.HasExited) { Fail "the injector exited (code $($p.ExitCode)); see logs/inject.log" }
if (-not $verified) { Fail "the injector did not translate any page; see logs/verify.json and logs/inject.log" }
Log 'verification passed: at least one page reports a working engine'

# Only now, with a verified working engine, redirect the app's own shortcuts.
if (-not $NoInstall) {
  try { Install-Redirect | Out-Null } catch { Log "WARN: could not redirect shortcuts: $($_.Exception.Message)" }
}

Log 'done'
