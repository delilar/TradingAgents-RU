param(
  [Parameter(Mandatory)][string]$V2SourceRoot,
  [Parameter(Mandatory)][string]$ResourceSourceBin,
  [Parameter(Mandatory)][string]$OutputRoot,
  [Parameter(Mandatory)][string]$DotnetExe,
  [Parameter(Mandatory)][string]$LocalNugetPackages
)
$ErrorActionPreference='Stop'
$src=(Resolve-Path -LiteralPath (Join-Path $V2SourceRoot 'project/OsEngine')).Path
$out=[IO.Path]::GetFullPath($OutputRoot)
$sdk=(Resolve-Path -LiteralPath $DotnetExe).Path
$packages=(Resolve-Path -LiteralPath $LocalNugetPackages).Path
if ((Test-Path -LiteralPath $out) -or $out.StartsWith($src+'\',[StringComparison]::OrdinalIgnoreCase)) {
    throw 'Use a new output directory outside the input source.'
}
$pins=@{
    'Market/Servers/Tester/ArcConditionalV2.cs'='7ecfb6e7a10ed8af4c01a2a6853233ad0fa63dcba6738d6164303091a6734bf6'
    'Market/Servers/Tester/TesterServer.cs'='33e03b6e1c91bca84a69b8d530d98979c801f58bc41c6acca0788090bb7a88b1'
}
foreach($file in $pins.Keys){
    if ((Get-FileHash -LiteralPath (Join-Path $src $file)).Hash -ne $pins[$file]) {throw "Unexpected v2 source: $file"}
}
$copyRoot=Join-Path $out 'src'
$copy=Join-Path $copyRoot 'project/OsEngine'
New-Item -ItemType Directory -Path $copy -Force | Out-Null
& robocopy $src $copy /E /XD bin obj .git .vs /NJH /NJS /NFL /NDL /NP | Out-Null
if($LASTEXITCODE -gt 7){throw 'Source copy failed'}
$refs=Join-Path $copy 'bin/Debug'
New-Item -ItemType Directory -Force -Path $refs | Out-Null
Get-ChildItem -LiteralPath (Join-Path $src 'bin/Debug') -File -Filter '*.dll' |
    Where-Object Name -ne 'OsEngine.dll' | Copy-Item -Destination $refs
$patch=Join-Path $PSScriptRoot 'patches/causal-ordinary-limit-v21.patch'
# Passing --directory relative to a parent repository can silently skip hunks. Apply
# against this isolated source root without discovering any enclosing Git worktree.
$savedCeiling=$env:GIT_CEILING_DIRECTORIES
try {
    $env:GIT_CEILING_DIRECTORIES=$out
    & git -C $copyRoot apply --check --ignore-space-change --whitespace=nowarn $patch
    if($LASTEXITCODE){throw 'Patch check failed'}
    & git -C $copyRoot apply --ignore-space-change --whitespace=nowarn $patch
    if($LASTEXITCODE){throw 'Patch application failed'}
} finally {$env:GIT_CEILING_DIRECTORIES=$savedCeiling}
foreach($file in $pins.Keys){
    $original=[IO.File]::ReadAllBytes((Join-Path $src $file))
    $patched=Join-Path $copy $file
    if ((Get-FileHash -LiteralPath $patched).Hash -eq $pins[$file]) {throw "Patch skipped: $file"}
    $encoding=[Text.UTF8Encoding]::new($original[0] -eq 0xef -and $original[1] -eq 0xbb -and $original[2] -eq 0xbf)
    $text=[IO.File]::ReadAllText($patched).Replace("`r`n","`n")
    if ([IO.File]::ReadAllText((Join-Path $src $file)).Contains("`r`n")) {$text=$text.Replace("`n","`r`n")}
    [IO.File]::WriteAllText($patched,$text,$encoding)
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'ArcOrdinaryCandleV21.cs') -Destination (Join-Path $copy 'Market/Servers/Tester/ArcOrdinaryCandleV21.cs')
$env:DOTNET_CLI_HOME=Join-Path $out 'sdk-home'
$env:DOTNET_CLI_TELEMETRY_OPTOUT='1'
$bin=Join-Path $out 'bin'
$log=Join-Path $out 'build.log'
& $sdk build (Join-Path $copy 'OsEngine.csproj') --source $packages -p:NuGetAudit=false "-p:RestorePackagesPath=$packages" -o $bin *> $log
if($LASTEXITCODE){throw "Native build failed: $log"}
& (Join-Path $PSScriptRoot 'provision-native-resources.ps1') -SourceBin $ResourceSourceBin -EngineBin $bin
Get-FileHash -LiteralPath (Join-Path $bin 'OsEngine.dll')
