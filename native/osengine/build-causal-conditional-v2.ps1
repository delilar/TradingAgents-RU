param(
  [Parameter(Mandatory)][string]$LegacySourceRoot,
  [Parameter(Mandatory)][string]$ResourceSourceBin,
  [Parameter(Mandatory)][string]$OutputRoot,
  [Parameter(Mandatory)][string]$DotnetExe,
  [Parameter(Mandatory)][string]$LocalNugetPackages
)
$ErrorActionPreference='Stop'
$src=(Resolve-Path -LiteralPath (Join-Path $LegacySourceRoot 'project/OsEngine')).Path
$out=[IO.Path]::GetFullPath($OutputRoot)
$sdk=(Resolve-Path -LiteralPath $DotnetExe).Path
$packages=(Resolve-Path -LiteralPath $LocalNugetPackages).Path
if ((Test-Path -LiteralPath $out) -or $out.StartsWith($src+'\',[StringComparison]::OrdinalIgnoreCase)) {
    throw 'Use a new output directory outside the input source.'
}
$pins=@{
    'Entity/Trade.cs'='23242f20adb2c9d36940e600ea707636b9c8d96c8a3f50bf66dc8fa2ecd5fd80'
    'Entity/Order.cs'='0464c7f369003ecfb08752c7ed4f0803034424c9b6fc69fb13bae73e6a1abe0c'
    'Entity/Position.cs'='4246fa59a8adf7ad40118fe56d5e0cd4ee30a0fd9794ba252c2f3493c570e812'
    'MCP/Modules/TesterApi.cs'='c8c10002f9d507100a0c16f9d43b666ff0da69e39b938a19b13c4ef2ee7367fd'
    'Market/Servers/Tester/TesterServer.cs'='447af6729bb16937f0fa5aff340ee9bc85d840019298d1d998a5a4a85ca013f2'
    'OsTrader/Panels/Tab/BotTabSimple.cs'='d47abb5ba76049bcc36c2cca608c2f381914d1be70e545b36d1dbc55b433c637'
}
foreach($file in $pins.Keys){
    if ((Get-FileHash -LiteralPath (Join-Path $src $file)).Hash -ne $pins[$file]) {throw "Unexpected v1 source: $file"}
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
$patch=Join-Path $PSScriptRoot 'patches/causal-conditional-v2.patch'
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
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'ArcConditionalV2.cs') -Destination (Join-Path $copy 'Market/Servers/Tester/ArcConditionalV2.cs')
$env:DOTNET_CLI_HOME=Join-Path $out 'sdk-home'
$env:DOTNET_CLI_TELEMETRY_OPTOUT='1'
$bin=Join-Path $out 'bin'
$log=Join-Path $out 'build.log'
& $sdk build (Join-Path $copy 'OsEngine.csproj') --source $packages -p:NuGetAudit=false "-p:RestorePackagesPath=$packages" -o $bin *> $log
if($LASTEXITCODE){throw "Native build failed: $log"}
& (Join-Path $PSScriptRoot 'provision-native-resources.ps1') -SourceBin $ResourceSourceBin -EngineBin $bin
Get-FileHash -LiteralPath (Join-Path $bin 'OsEngine.dll')
