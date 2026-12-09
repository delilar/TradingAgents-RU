param(
  [Parameter(Mandatory)][string]$EngineBin,
  [Parameter(Mandatory)][string]$OutputRoot,
  [Parameter(Mandatory)][string]$DotnetExe
)
$ErrorActionPreference='Stop';$EngineBin=(Resolve-Path $EngineBin).Path;$DotnetExe=(Resolve-Path $DotnetExe).Path;$OutputRoot=[IO.Path]::GetFullPath($OutputRoot)
if(Test-Path -LiteralPath $OutputRoot){throw 'TEST_ONLY output root must be new'}
if($OutputRoot.StartsWith($EngineBin+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)){throw 'Output must not be inside engine directory'}
if(Get-NetTCPConnection -LocalPort 16506 -State Listen -ErrorAction SilentlyContinue){throw 'Dedicated local fixture port already in use'}
$bin=Join-Path $OutputRoot 'bin';$probe=Join-Path $OutputRoot 'probe';$data=Join-Path $OutputRoot 'synthetic-data'
New-Item -ItemType Directory -Force -Path $bin,$probe,$data,(Join-Path $bin 'Engine'),(Join-Path $bin 'Custom/Robots')|Out-Null
Get-ChildItem -LiteralPath $EngineBin -File|Where-Object{$_.Extension -in '.dll','.exe','.json','.config','.pdb'}|Copy-Item -Destination $bin
foreach($relative in @('Images','runtimes')){if(Test-Path -LiteralPath (Join-Path $EngineBin $relative)){Copy-Item -LiteralPath (Join-Path $EngineBin $relative) -Destination $bin -Recurse}}
& (Join-Path $PSScriptRoot 'provision-native-resources.ps1') -SourceBin $EngineBin -EngineBin $bin | Format-Table -AutoSize
$fixture=Join-Path $PSScriptRoot 'tests';Copy-Item -LiteralPath (Join-Path $fixture 'ArcSyntheticMarketProbe.cs') -Destination (Join-Path $bin 'Custom/Robots')
foreach($file in @('MarketStressProbe.cs','MarketStressProbe.csproj')){Copy-Item -LiteralPath (Join-Path $fixture $file) -Destination $probe}
if((Get-FileHash -LiteralPath (Join-Path $bin 'OsEngine.dll')).Hash -ne (Get-FileHash -LiteralPath (Join-Path $EngineBin 'OsEngine.dll')).Hash){throw 'Copied binary drift'}
$pins=@{'ARC_TEST_ONLY.txt'='8B2416F6509FD8C6470DA91562433CE8704CDE44F7E0C2846E32C70CC30F077B';'SecurityTestSettings.txt'='DC741D5805BAC5231551338331B32865D9A8A4F5EBD2958DA293A0D96A20A1B0'}
foreach($file in $pins.Keys){$source=Join-Path (Join-Path $fixture 'fixtures') $file;if((Get-FileHash -LiteralPath $source).Hash -ne $pins[$file]){throw 'Synthetic fixture drift'};Copy-Item -LiteralPath $source -Destination $data}
$env:DOTNET_CLI_HOME=Join-Path $OutputRoot 'sdk-home';$env:DOTNET_ROOT=Split-Path $DotnetExe -Parent;$env:DOTNET_ROOT_X64=$env:DOTNET_ROOT
$probeBin=Join-Path $OutputRoot 'probe-bin'; & $DotnetExe build (Join-Path $probe 'MarketStressProbe.csproj') "-p:NativeEngineDir=$bin" -p:NuGetAudit=false -o $probeBin
if($LASTEXITCODE){throw 'Probe build failed'}
$old=$env:OSENGINE_ARC_CANDLE_MARKET_SLIPPAGE_V1
try{
  $env:OSENGINE_ARC_CANDLE_MARKET_SLIPPAGE_V1='1'; & $DotnetExe (Join-Path $probeBin 'MarketStressProbe.dll') $bin (Join-Path $OutputRoot 'reflection-enabled.json') enabled
  if($LASTEXITCODE){throw 'Enabled reflection test failed'}
  Remove-Item Env:OSENGINE_ARC_CANDLE_MARKET_SLIPPAGE_V1 -ErrorAction SilentlyContinue; & $DotnetExe (Join-Path $probeBin 'MarketStressProbe.dll') $bin (Join-Path $OutputRoot 'reflection-legacy.json') legacy
  if($LASTEXITCODE){throw 'Legacy reflection test failed'}
  $env:OSENGINE_ARC_CANDLE_MARKET_SLIPPAGE_V1='1';$key=[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32));[IO.File]::WriteAllLines((Join-Path $bin 'Engine/McpSettings.txt'),@('16506',$key,'True','False','127.0.0.1|any;::1|any'));$key=$null
  $process=Start-Process -FilePath (Join-Path $bin 'OsEngine.exe') -ArgumentList '-testerlight' -WorkingDirectory $bin -WindowStyle Hidden -PassThru
  try{& node (Join-Path $fixture 'run-synthetic-pair.mjs') $OutputRoot;if($LASTEXITCODE){throw 'Synthetic native pair failed'}} finally{if(-not $process.HasExited){Stop-Process -Id $process.Id -Force}}
}finally{$env:OSENGINE_ARC_CANDLE_MARKET_SLIPPAGE_V1=$old}
