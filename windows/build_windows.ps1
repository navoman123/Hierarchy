param(
  [string]$NodeVersion = "22.14.0"
)
$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $PSScriptRoot
$PkgJson = Get-Content (Join-Path $RootDir "package.json") -Raw | ConvertFrom-Json
$Version = if ($PkgJson.version) { $PkgJson.version } else { "4.0.0" }

$DistDir = Join-Path $RootDir "dist"
$StageDir = Join-Path $DistDir "win-stage"
$AppDir = Join-Path $StageDir "app"
$RuntimeDir = Join-Path $StageDir "runtime"

Write-Host "Building Hierarchy v$Version for Windows x64..."

if (Test-Path $StageDir) { Remove-Item $StageDir -Recurse -Force }
New-Item -ItemType Directory -Path $AppDir, $RuntimeDir -Force | Out-Null

# 1. Copy clean runtime payload into app\
foreach ($item in @("server", "web", "config", "scripts", "package.json", "package-lock.json", "node_modules")) {
  $src = Join-Path $RootDir $item
  if (Test-Path $src) {
    Copy-Item $src -Destination (Join-Path $AppDir $item) -Recurse -Force
  }
}

# 2. Bundle official Node.js win-x64 runtime (so PC doesn't even need Node installed)
$CacheDir = Join-Path $DistDir "cache"
New-Item -ItemType Directory -Path $CacheDir -Force | Out-Null
$NodeZipName = "node-v$NodeVersion-win-x64.zip"
$NodeZipPath = Join-Path $CacheDir $NodeZipName
if (-not (Test-Path $NodeZipPath)) {
  $Url = "https://nodejs.org/dist/v$NodeVersion/$NodeZipName"
  Write-Host "Downloading $Url ..."
  Invoke-WebRequest -Uri $Url -OutFile $NodeZipPath -UseBasicParsing
}
$NodeExtract = Join-Path $CacheDir "node-v$NodeVersion-win-x64"
if (Test-Path $NodeExtract) { Remove-Item $NodeExtract -Recurse -Force }
Expand-Archive -Path $NodeZipPath -DestinationPath $CacheDir -Force
Copy-Item (Join-Path $NodeExtract "node.exe") -Destination (Join-Path $RuntimeDir "node.exe") -Force
Write-Host "Bundled runtime\node.exe v$NodeVersion"

# 3. Generate icon
$IconPath = Join-Path $StageDir "Hierarchy.ico"
& (Join-Path $PSScriptRoot "icon_gen.ps1") -OutPath $IconPath

# 4. Compile Hierarchy.exe with built-in .NET Framework csc.exe (zero external dependencies)
$CscCandidates = @(
  "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
  "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe"
)
$Csc = $CscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $Csc) {
  throw "Could not find .NET Framework csc.exe"
}
$ExePath = Join-Path $StageDir "Hierarchy.exe"
Write-Host "Compiling $ExePath using $Csc ..."
& $Csc /nologo /target:winexe /optimize+ /platform:x64 `
  "/win32icon:$IconPath" `
  "/out:$ExePath" `
  /r:System.dll `
  /r:System.Drawing.dll `
  /r:System.Windows.Forms.dll `
  (Join-Path $PSScriptRoot "Hierarchy.cs")
if ($LASTEXITCODE -ne 0) {
  throw "csc.exe compilation failed with exit code $LASTEXITCODE"
}

# 5. Add quick README for transfer
@"
Hierarchy v$Version (Windows x64 Portable)
==========================================

Quick Start:
  1. Double-click Hierarchy.exe
  2. It starts the bundled Node.js server locally on http://127.0.0.1:4317
     and opens the Monitor UI (with a system tray icon).
  3. Click Setup -> "Install into Antigravity" (or copy the MCP snippet for OpenBot).

CLI Modes (for OpenBot / Antigravity / scripting):
  Hierarchy.exe --mcp       Run stdio MCP bridge
  Hierarchy.exe --server    Run HTTP server headless
  Hierarchy.exe --doctor    Check dependencies (Git, OpenCode CLI, etc.)

No separate Node.js install is required (runtime\node.exe is bundled).
To stop completely, right-click the Hierarchy tray icon -> Quit Hierarchy.
"@ | Set-Content -Path (Join-Path $StageDir "README-WINDOWS.txt") -Encoding UTF8

# 6. Create portable ZIP
$ZipOut = Join-Path $DistDir "Hierarchy-$Version-win-x64-portable.zip"
if (Test-Path $ZipOut) { Remove-Item $ZipOut -Force }
Compress-Archive -Path (Join-Path $StageDir "*") -DestinationPath $ZipOut -CompressionLevel Optimal
Write-Host "Created portable ZIP: $ZipOut"

# 7. Compile single-file installer Hierarchy-Setup-$Version.exe with Inno Setup
$IsccCandidates = @(
  "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
  "$env:ProgramFiles\Inno Setup 6\ISCC.exe"
)
$Iscc = $IsccCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $Iscc) {
  $cmd = Get-Command ISCC.exe -ErrorAction SilentlyContinue
  if ($cmd) { $Iscc = $cmd.Source }
}
if ($Iscc) {
  Write-Host "Compiling single-file installer with $Iscc ..."
  & $Iscc "/DAppVersion=$Version" (Join-Path $PSScriptRoot "installer.iss")
  if ($LASTEXITCODE -ne 0) {
    throw "ISCC.exe failed with exit code $LASTEXITCODE"
  }
  Write-Host "Created installer: $(Join-Path $DistDir "Hierarchy-Setup-$Version.exe")"
} else {
  Write-Warning "Inno Setup (ISCC.exe) not found; skipped Hierarchy-Setup-$Version.exe."
}
