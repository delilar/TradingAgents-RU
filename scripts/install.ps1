# SPDX-License-Identifier: Apache-2.0
<#
.SYNOPSIS
Build this source checkout on Windows with Node.js 22 or later.
.PARAMETER SkipDependencies
Reuse this checkout's installed dependencies instead of running npm ci.
#>
[CmdletBinding()]
param([switch]$SkipDependencies)

$ErrorActionPreference = 'Stop'
$repoDir = Split-Path -Parent $PSScriptRoot
$nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeCommand) { throw 'Node.js 22 or later is required. Install Node.js, reopen PowerShell, and retry.' }
$nodeMajor = & $nodeCommand.Source -p 'Number.parseInt(process.versions.node)'
if ($LASTEXITCODE -ne 0 -or [int]$nodeMajor -lt 22) { throw 'Node.js 22 or later is required.' }
# Use npm.cmd directly: npm.ps1 may be blocked by the user's execution policy.
$npmCommand = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $npmCommand) { throw 'npm.cmd was not found. Install npm with Node.js and reopen PowerShell.' }

Push-Location -LiteralPath $repoDir
try {
    if (-not $SkipDependencies) {
        & $npmCommand.Source ci
        if ($LASTEXITCODE -ne 0) { throw "Dependency installation failed (exit $LASTEXITCODE)." }
    }
    & $npmCommand.Source run build
    if ($LASTEXITCODE -ne 0) { throw "Build failed (exit $LASTEXITCODE)." }
    & $nodeCommand.Source (Join-Path $repoDir 'dist/cli/main.js') --version
    if ($LASTEXITCODE -ne 0) { throw "The built application failed to start (exit $LASTEXITCODE)." }
    Write-Host 'Ready. Run .\scripts\run.ps1, or .\scripts\run.ps1 -p "your question".'
} finally {
    Pop-Location
}
