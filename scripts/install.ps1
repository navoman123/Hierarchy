# Hierarchy Windows Installer (PowerShell)
$ErrorActionPreference = "Stop"

$ProjectDir = Split-Path -Parent $PSScriptRoot
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
  Write-Error "Node.js 22+ is required. Install from https://nodejs.org/"
  exit 1
}

$NodeVer = (& $NodeCmd.Source -v).Trim()
Write-Host "Using Node: $($NodeCmd.Source) ($NodeVer)"
$NodeMajor = [int](($NodeVer -replace '^v','').Split('.')[0])
if ($NodeMajor -lt 22) {
  Write-Error "Node.js 22+ is required (found $NodeVer). Upgrade from https://nodejs.org/"
  exit 1
}

if (-not (Test-Path (Join-Path $ProjectDir "node_modules\@opencode-ai\sdk"))) {
  $NpmCmd = Get-Command npm -ErrorAction SilentlyContinue
  if ($NpmCmd) {
    Write-Host "Installing dependencies..."
    Push-Location $ProjectDir
    try { & $NpmCmd.Source install --omit=dev } finally { Pop-Location }
  } else {
    Write-Warning "node_modules missing and npm not found on PATH."
  }
}

Write-Host "Running Hierarchy doctor..."
& $NodeCmd.Source (Join-Path $ProjectDir "scripts\doctor.js")

Write-Host ""
Write-Host "Start the monitor UI with:"
Write-Host "  node `"$ProjectDir\server\index.js`""
Write-Host "Then open http://127.0.0.1:4317 and click Settings -> Harnesses -> 'Install into Antigravity'."
