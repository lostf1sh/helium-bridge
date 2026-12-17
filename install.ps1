# hb installer for Windows: builds hb.exe, registers it with Helium and gives every coding agent the helium skill.
#   powershell -ExecutionPolicy Bypass -File install.ps1
# hb browse / hb repl aren't available on Windows yet; tabs, groups, events, hooks, userscripts, history,
# hb eval, hb shot and hb cdp-url are.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not (Test-Path (Join-Path $root "src\main.ts"))) { throw "run install.ps1 from the helium-bridge folder" }
Set-Location $root

$data = Join-Path $env:LOCALAPPDATA "imput\Helium\User Data"
if (-not (Test-Path $data)) { throw "Helium isn't installed (or hasn't been opened once): get it from https://helium.computer" }

$bun = (Get-Command bun -ErrorAction SilentlyContinue).Source
if (-not $bun) { throw "Bun is needed to build hb: install it from https://bun.sh, then run this again" }

Write-Host "Building hb" -ForegroundColor White
$dist = Join-Path $root "dist"
New-Item -ItemType Directory -Force -Path $dist | Out-Null
$staging = Join-Path $dist (".install-staging-" + $PID)
New-Item -ItemType Directory -Force -Path $staging | Out-Null
try {
  Push-Location $staging
  try {
    & $bun build (Join-Path $root "src\main.ts") --compile --outfile (Join-Path $staging "hb.exe") | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "build failed" }
  } finally {
    Pop-Location
  }
  $dest = Join-Path $dist "hb.exe"
  Get-ChildItem $dist -Filter "hb.exe.old*" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
  if (Test-Path $dest) { Move-Item -Force $dest (Join-Path $dist ("hb.exe.old-" + $PID)) }
  Move-Item -Force (Join-Path $staging "hb.exe") $dest
} finally {
  Remove-Item -Recurse -Force $staging -ErrorAction SilentlyContinue
}

if ((Test-Path (Join-Path $data "lockfile")) -and -not (Select-String -Path (Join-Path $data "Local State") -Pattern '"user-enabled":true' -Quiet)) {
  Read-Host "Helium is open: close it so hb can turn on its DevTools endpoint, then press Enter"
}

Write-Host "Connecting hb to Helium" -ForegroundColor White
& .\dist\hb.exe setup
Write-Host "Installing the helium skill for your coding agents" -ForegroundColor White
& .\dist\hb.exe skills install --auto

# Refresh running hooks task and native host on updates (no-ops on a fresh install)
try { & .\dist\hb.exe hooks restart --if-installed } catch {}
try {
  & .\dist\hb.exe call ping *> $null
  if ($LASTEXITCODE -eq 0) { & .\dist\hb.exe reload *> $null }
} catch {}

# hb on PATH, for this user
$path = [Environment]::GetEnvironmentVariable("Path", "User")
if (($path -split ";") -notcontains $dist) {
  [Environment]::SetEnvironmentVariable("Path", ($path.TrimEnd(";") + ";" + $dist), "User")
  Write-Host "Added $dist to your PATH (open a new terminal)"
}

Write-Host ""
Write-Host "Last step: restart Helium, click 'Action Required' at the top right and enable Helium Bridge." -ForegroundColor White
Write-Host "If it doesn't show up: helium://extensions -> Developer mode -> Load unpacked -> $(Join-Path $root 'extension')"
Write-Host ""
Write-Host "Then check everything with:  hb doctor"
