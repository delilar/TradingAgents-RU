param(
    [Parameter(Mandatory)][string]$SourceBin,
    [Parameter(Mandatory)][string]$OutputRoot
)
$ErrorActionPreference = 'Stop'
$SourceBin = (Resolve-Path -LiteralPath $SourceBin).Path
$OutputRoot = [IO.Path]::GetFullPath($OutputRoot)
if (Test-Path -LiteralPath $OutputRoot) { throw 'Resource test output must be new' }
if ($OutputRoot.StartsWith($SourceBin + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Resource test output must not be in source' }
$provision = Join-Path (Split-Path -Parent $PSScriptRoot) 'provision-native-resources.ps1'
$ok = Join-Path $OutputRoot 'verified'
$conflict = Join-Path $OutputRoot 'conflict'
$missing = Join-Path $OutputRoot 'missing-source'
$untouched = Join-Path $OutputRoot 'untouched'
New-Item -ItemType Directory -Force -Path $ok,(Join-Path $conflict 'Wiki'),$missing,$untouched | Out-Null

function Expect-Failure([scriptblock]$action, [string]$pattern) {
    $failed = $false
    try { & $action | Out-Null } catch {
        if ($_.Exception.Message -notmatch $pattern) { throw }
        $failed = $true
    }
    if (-not $failed) { throw "Expected failure matching: $pattern" }
}

$result = @(& $provision -SourceBin $SourceBin -EngineBin $ok)
if ($result.Count -ne 5 -or @($result | Where-Object {$_.Resource -ne 'InstructionPost' -and $_.Records -gt 0}).Count -ne 4) {
    throw 'Expected all four nonempty connector snapshots and one PNG'
}
foreach ($file in $result) {
    if ((Get-FileHash -LiteralPath $file.Path).Hash -ne $file.SHA256) { throw 'Copied resource hash mismatch' }
}
$checked = @(& $provision -SourceBin $SourceBin -EngineBin $ok -Check)
if ($checked.Count -ne 5 -or ($checked.SHA256 -join ';') -cne ($result.SHA256 -join ';')) { throw 'Read-only verification mismatch' }

$existing = Join-Path $conflict 'Wiki/moex_iss_securities.md'
[IO.File]::WriteAllText($existing, 'TEST_ONLY existing file must be preserved')
$oldHash = (Get-FileHash -LiteralPath $existing).Hash
Expect-Failure { & $provision -SourceBin $SourceBin -EngineBin $conflict } 'Existing MoexDataServer native resource differs'
if ((Get-FileHash -LiteralPath $existing).Hash -ne $oldHash -or @(Get-ChildItem -LiteralPath $conflict -Recurse -File).Count -ne 1) {
    throw 'Unexpected mutation when a resource conflicts'
}
Expect-Failure { & $provision -SourceBin $missing -EngineBin $untouched } 'Required MoexDataServer native resource not found'
if (@(Get-ChildItem -LiteralPath $untouched -Force).Count -ne 0) { throw 'Target mutated despite missing source resource' }
Expect-Failure { & $provision -SourceBin $SourceBin -EngineBin $untouched -Check } 'Required MoexDataServer native resource target not found'
if (@(Get-ChildItem -LiteralPath $untouched -Force).Count -ne 0) { throw 'Read-only verification unexpectedly mutated target' }
'PASS: complete corpus, exact copies, read-only verification, fail-closed missing/conflicting paths'
