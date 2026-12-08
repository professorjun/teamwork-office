$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $scriptDir

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Error "Node.js is required (>= 22.13). Please install Node.js and retry."
    exit 1
}

$nodeVersion = & node -v
Write-Host "[teamwork-office] Detected Node.js $nodeVersion"

$installScript = Join-Path $scriptDir "scripts\install.mjs"
if (-not (Test-Path $installScript)) {
    Write-Error "Missing scripts\install.mjs"
    exit 1
}

& node $installScript @args
exit $LASTEXITCODE
