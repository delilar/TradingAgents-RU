param(
  [Parameter(Mandatory)][string]$SourceRoot,
  [Parameter(Mandatory)][string]$OutputRoot,
  [Parameter(Mandatory)][string]$DotnetExe,
  [Parameter(Mandatory)][string]$LocalNugetPackages,
  [string]$ResourceSourceBin,
  [switch]$WithInstructionCellFallback
)
$ErrorActionPreference='Stop'
$SourceRoot=(Resolve-Path -LiteralPath $SourceRoot).Path
$DotnetExe=(Resolve-Path -LiteralPath $DotnetExe).Path
$LocalNugetPackages=(Resolve-Path -LiteralPath $LocalNugetPackages).Path
$OutputRoot=[IO.Path]::GetFullPath($OutputRoot)
if(Test-Path -LiteralPath $OutputRoot){throw 'Output root must be new'}
if($OutputRoot.StartsWith($SourceRoot+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)){throw 'Output root cannot be within source'}
$src=Join-Path $SourceRoot 'project/OsEngine'
$pins=@{'Market/Servers/Tester/TesterServer.cs'='D4E7A63627F823DCD90744B52A8C50C01C62735C5B5A14AA8D907235BBD9837C';'MCP/Modules/TesterApi.cs'='761C0A4723B23ECC7C77784BCE26E342204AA7A976FE7DA234594BE36555088B'}
if($WithInstructionCellFallback){$pins['OsTrader/Gui/BotTabsPainter.cs']='287E72662CAB23E0F8976B70821EBE1A195D9E9FF46F6C4F3ABCE9A9BB9C9877'}
foreach($rel in $pins.Keys){if((Get-FileHash -LiteralPath (Join-Path $src $rel)).Hash -ne $pins[$rel]){throw "Unexpected pre-patch source: $rel"}}
$copyRoot=Join-Path $OutputRoot 'src';$copy=Join-Path $copyRoot 'project/OsEngine'
New-Item -ItemType Directory -Force -Path $copy | Out-Null
# Never copy source bin/obj runtime, Engine configuration or historical/sensitive files.
& robocopy $src $copy /E /XD bin obj .git .vs /NJH /NJS /NFL /NDL /NP | Out-Null
if($LASTEXITCODE -gt 7){throw 'Unable to copy project source'}
$references=Join-Path $copy 'bin/Debug';New-Item -ItemType Directory -Force -Path $references | Out-Null
Get-ChildItem -LiteralPath (Join-Path $src 'bin/Debug') -File -Filter '*.dll'|Where-Object{$_.Name -ne 'OsEngine.dll'}|Copy-Item -Destination $references
$patches=@('patches/candle-market-slippage-v1.patch')
if($WithInstructionCellFallback){$patches+='patches/bot-tabs-instruction-cell-v1.patch'}
foreach($relativePatch in $patches){
  $patch=Join-Path $PSScriptRoot $relativePatch
  & git -C $copyRoot apply --check --ignore-space-change --whitespace=nowarn $patch
  if($LASTEXITCODE){throw "Patch check failed: $relativePatch"}
  & git -C $copyRoot apply --ignore-space-change --whitespace=nowarn $patch
  if($LASTEXITCODE){throw "Patch application failed: $relativePatch"}
}
# Restore the original per-file line endings and UTF-8 BOM; produce byte-identical amended files.
foreach($rel in $pins.Keys){$original=[IO.File]::ReadAllBytes((Join-Path $src $rel));$patched=Join-Path $copy $rel;$enc=[Text.UTF8Encoding]::new($original.Length -gt 2 -and $original[0] -eq 0xef -and $original[1] -eq 0xbb -and $original[2] -eq 0xbf);$text=[IO.File]::ReadAllText($patched);$old=[IO.File]::ReadAllText((Join-Path $src $rel));$text=$text.Replace("`r`n","`n");if($old.Contains("`r`n")){$text=$text.Replace("`n","`r`n")};[IO.File]::WriteAllText($patched,$text,$enc)}
$env:DOTNET_CLI_HOME=Join-Path $OutputRoot 'sdk-home';$env:DOTNET_CLI_TELEMETRY_OPTOUT='1';$env:DOTNET_SKIP_FIRST_TIME_EXPERIENCE='1'
$log=Join-Path $OutputRoot 'build.log';$bin=Join-Path $OutputRoot 'bin';
& $DotnetExe build (Join-Path $copy 'OsEngine.csproj') --source $LocalNugetPackages -p:NuGetAudit=false "-p:RestorePackagesPath=$LocalNugetPackages" -o $bin *> $log
if($LASTEXITCODE){throw "Build failed: $log"}
if(-not $ResourceSourceBin){$ResourceSourceBin=Join-Path $src 'bin/Debug'}
& (Join-Path $PSScriptRoot 'provision-native-resources.ps1') -SourceBin $ResourceSourceBin -EngineBin $bin | Format-Table -AutoSize
$hash=(Get-FileHash -LiteralPath (Join-Path $bin 'OsEngine.dll')).Hash.ToLowerInvariant()
"New isolated DLL SHA256: $hash. Not automatically approved; verify both native paired executions and pin its exact identity."
