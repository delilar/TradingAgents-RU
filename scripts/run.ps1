# SPDX-License-Identifier: Apache-2.0
# Run this source checkout from any working directory; forward the original CLI arguments.
$ErrorActionPreference = 'Stop'
$entryFile = Join-Path (Split-Path -Parent $PSScriptRoot) 'dist/cli/main.js'
if (-not (Test-Path -LiteralPath $entryFile -PathType Leaf)) {
    throw 'Build this checkout first: .\scripts\install.ps1'
}
$nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeCommand) { throw 'Node.js 22 or later is required.' }
# A local RU checkout has no published fork release yet. Never offer upstream as an update to it.
$previousUpdateCheck = $env:TRADINGAGENTS_NO_UPDATE_CHECK
try {
    $env:TRADINGAGENTS_NO_UPDATE_CHECK = '1'
    & $nodeCommand.Source $entryFile @args
    $runExitCode = $LASTEXITCODE
} finally {
    $env:TRADINGAGENTS_NO_UPDATE_CHECK = $previousUpdateCheck
}
exit $runExitCode
