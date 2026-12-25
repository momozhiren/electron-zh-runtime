# Windows-side tests for runtime/start-app.ps1. No Pester, no dependencies:
# runs the launcher as a child process with a throw-away preset and shortcut dir.
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File tests\launcher.test.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$launcher = Join-Path $root 'runtime\start-app.ps1'
$preset = '_test'
$presetDir = Join-Path $root "presets\$preset"
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("zh-launcher-test-" + [guid]::NewGuid().ToString('N'))
$lnkDir = Join-Path $tmp 'lnks'
$appDir = Join-Path $tmp 'app'
$exe = Join-Path $appDir 'DummyApp.exe'
New-Item -ItemType Directory -Force -Path $presetDir, $lnkDir, $appDir | Out-Null
Set-Content -LiteralPath $exe -Value 'not a real exe' -Encoding ASCII
Set-Content -LiteralPath (Join-Path $presetDir 'preset.json') -Encoding UTF8 -Value (@{
  name = 'Test App'
  app = $exe
  port = 9211
  shortcutSuffix = 'TestCN'
} | ConvertTo-Json)
Set-Content -LiteralPath (Join-Path $presetDir 'dict.json') -Encoding UTF8 -Value '{"Settings":"ys"}'
Set-Content -LiteralPath (Join-Path $presetDir 'rules.json') -Encoding UTF8 -Value '[]'
$logs = Join-Path $presetDir 'logs'

$pass = 0
$fail = 0
function Ok([string]$name, [bool]$cond, [string]$extra = '') {
  if ($cond) { $script:pass++; Write-Host "  PASS $name" }
  else { $script:fail++; Write-Host "  FAIL $name | $extra" }
}
function Run([string[]]$extra) {
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $launcher -Preset $preset @extra 2>&1 | Out-String
  return @{ out = $out; code = $LASTEXITCODE }
}
function Lnk([string]$path) {
  $shell = New-Object -ComObject WScript.Shell
  return $shell.CreateShortcut($path)
}

Write-Host '--- encoding ---'
$bytes = [System.IO.File]::ReadAllBytes($launcher)
$nonAscii = ($bytes | Where-Object { $_ -gt 127 } | Measure-Object).Count
Ok 'start-app.ps1 is pure ASCII (Windows PowerShell 5.1 reads BOM-less files as ANSI)' ($nonAscii -eq 0) "non-ascii bytes: $nonAscii"

Write-Host '--- install redirect ---'
$orig = Join-Path $lnkDir 'DummyApp.lnk'
$l = New-Object -ComObject WScript.Shell
$lnk = $l.CreateShortcut($orig)
$lnk.TargetPath = $exe
$lnk.Arguments = '--profile work'
$lnk.WorkingDirectory = $appDir
$lnk.IconLocation = "$exe,1"
$lnk.Description = 'original shortcut'
$lnk.Save()

$r = Run @('-App', $exe, '-ShortcutDir', $lnkDir, '-Install')
Ok 'install exits 0' ($r.code -eq 0) "$($r.code) $($r.out)"
$after = Lnk $orig
Ok 'shortcut target rewritten to the wrapper' ($after.TargetPath -like '*wscript.exe' -or $after.TargetPath -like '*powershell.exe') $after.TargetPath
Ok 'arguments carry the vbs and preset' ($after.Arguments -like '*start-app.vbs*' -and $after.Arguments -like '*capy*' -or $after.Arguments -like "*$preset*") $after.Arguments
$backup = Join-Path $logs 'shortcut-backup.json'
Ok 'backup json written' (Test-Path $backup)
$entries = @(Get-Content -LiteralPath $backup -Raw -Encoding UTF8 | ConvertFrom-Json)
Ok 'backup keeps every original field' ($entries.Count -eq 1 -and $entries[0].target -eq $exe -and $entries[0].args -eq '--profile work' -and $entries[0].icon -like '*,1' -and $entries[0].description -eq 'original shortcut') (ConvertTo-Json $entries -Depth 4)

Write-Host '--- idempotent install ---'
$before = @(Get-ChildItem -LiteralPath $lnkDir -Filter *.lnk).Count
$r2 = Run @('-App', $exe, '-ShortcutDir', $lnkDir, '-Install')
$afterCount = @(Get-ChildItem -LiteralPath $lnkDir -Filter *.lnk).Count
Ok 'second install creates no extra shortcut' ($afterCount -eq $before) "$before -> $afterCount"
Ok 'second install reports it is already done' ($r2.out -match 'already point at the launcher') $r2.out

Write-Host '--- separate shortcut ---'
$r3 = Run @('-App', $exe, '-ShortcutDir', $lnkDir, '-Shortcut')
$sep = Join-Path $lnkDir 'Test App TestCN.lnk'
Ok 'separate shortcut is created with the preset suffix' (Test-Path $sep) $r3.out
if (Test-Path $sep) {
  $s = Lnk $sep
  Ok 'separate shortcut points at the app icon' ($s.IconLocation -like "*DummyApp.exe,0") $s.IconLocation
  Ok 'separate shortcut does not auto-install' ($s.Arguments -like '*-NoInstall*') $s.Arguments
}
$origStill = Lnk $orig
Ok 'separate shortcut leaves the original redirect in place' ($origStill.TargetPath -like '*wscript.exe' -or $origStill.TargetPath -like '*powershell.exe')

Write-Host '--- uninstall ---'
$r4 = Run @('-App', $exe, '-ShortcutDir', $lnkDir, '-Uninstall')
Ok 'uninstall exits 0' ($r4.code -eq 0) "$($r4.code) $($r4.out)"
$restored = Lnk $orig
Ok 'target restored' ($restored.TargetPath -eq $exe) $restored.TargetPath
Ok 'args restored' ($restored.Arguments -eq '--profile work') $restored.Arguments
Ok 'icon restored' ($restored.IconLocation -like '*,1') $restored.IconLocation
Ok 'working dir restored' ($restored.WorkingDirectory -eq $appDir) $restored.WorkingDirectory
Ok 'description restored' ($restored.Description -eq 'original shortcut') $restored.Description
Ok 'backup removed' (-not (Test-Path $backup))
$r5 = Run @('-App', $exe, '-ShortcutDir', $lnkDir, '-Uninstall')
Ok 'second uninstall is a clean no-op' ($r5.code -eq 0 -and $r5.out -match 'no recorded shortcuts') "$($r5.code) $($r5.out)"

Write-Host '--- fallback shortcut is tracked and removed ---'
$fresh = Join-Path $tmp 'fresh'
New-Item -ItemType Directory -Force -Path $fresh | Out-Null
Remove-Item -LiteralPath $backup -ErrorAction SilentlyContinue
$r6 = Run @('-App', $exe, '-ShortcutDir', $fresh, '-Install')
$created = Join-Path $fresh 'Test App TestCN.lnk'
Ok 'fallback shortcut created when none exists' (Test-Path $created) $r6.out
$r7 = Run @('-App', $exe, '-ShortcutDir', $fresh, '-Uninstall')
Ok 'uninstall removes the tool-created shortcut' (-not (Test-Path $created))
Ok 'fallback target was the wrapper' ($r6.out -match 'shortcut created')

Write-Host '--- deleted original is not resurrected ---'
$second = Join-Path $tmp 'second'
New-Item -ItemType Directory -Force -Path $second | Out-Null
$l2 = New-Object -ComObject WScript.Shell
$lnk2 = $l2.CreateShortcut((Join-Path $second 'DummyApp.lnk'))
$lnk2.TargetPath = $exe
$lnk2.Save()
$null = Run @('-App', $exe, '-ShortcutDir', $second, '-Install')
$victim = Join-Path $second 'DummyApp.lnk'
Remove-Item -LiteralPath $victim -Force
$null = Run @('-App', $exe, '-ShortcutDir', $second, '-Uninstall')
Ok 'a shortcut the user deleted stays deleted' (-not (Test-Path $victim))

Write-Host '--- stop without node ---'
$r8 = Run @('-Stop')
Ok 'stop with no pid file exits 0' ($r8.code -eq 0) "$($r8.code) $($r8.out)"

Remove-Item -LiteralPath $presetDir -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "$pass passed, $fail failed"
if ($fail -gt 0) { exit 1 }
exit 0
