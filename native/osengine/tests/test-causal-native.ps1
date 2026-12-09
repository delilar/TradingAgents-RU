param(
    [Parameter(Mandatory)][string]$EngineBin,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$ExpectedSha256,
    [Parameter(Mandatory)][ValidateSet('v2','v21')][string]$Release,
    [Parameter(Mandatory)][string]$OutputRoot,
    [Parameter(Mandatory)][string]$DotnetExe,
    [Parameter(Mandatory)][string]$LocalNugetPackages
)
$ErrorActionPreference='Stop'
$out=[IO.Path]::GetFullPath($OutputRoot)
if(Test-Path -LiteralPath $out){throw 'Use a new output directory'}
$native=(Resolve-Path -LiteralPath $EngineBin).Path
$sdk=(Resolve-Path -LiteralPath $DotnetExe).Path
$packages=(Resolve-Path -LiteralPath $LocalNugetPackages).Path
$expected=$ExpectedSha256.ToLowerInvariant()
if((Get-FileHash -LiteralPath (Join-Path $native 'OsEngine.dll')).Hash -ne $expected){throw 'Native hash differs'}
$src=Join-Path $out 'src'
New-Item -ItemType Directory -Path $src -Force|Out-Null
foreach($file in 'OrdinaryCandleProbe.cs','OrdinaryCandleProbe.csproj','CausalConditionalProbe.cs','CausalConditionalProbe.csproj'){
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $src
}
$saved=@{}
$names=@('OSENGINE_ARC_CONDITIONAL_V2','OSENGINE_ARC_CONDITIONAL_V21','OSENGINE_ARC_CANDLE_MARKET_SLIPPAGE_V1','OSENGINE_ARC_STOP_PROFIT_TRACE_V1','DOTNET_CLI_HOME')
foreach($name in $names){$saved[$name]=[Environment]::GetEnvironmentVariable($name)}
try{
    $env:DOTNET_CLI_HOME=Join-Path $out 'sdk-home'
    $env:OSENGINE_ARC_CANDLE_MARKET_SLIPPAGE_V1='1'
    $env:OSENGINE_ARC_STOP_PROFIT_TRACE_V1=Join-Path $out 'trace.jsonl'
    foreach($probe in 'CausalConditionalProbe','OrdinaryCandleProbe'){
        $probeBin=Join-Path $out $probe
        & $sdk build (Join-Path $src "$probe.csproj") --source $packages -p:NuGetAudit=false "-p:RestorePackagesPath=$packages" "-p:NativeEngineDir=$native" -o $probeBin
        if($LASTEXITCODE){throw "$probe build failed"}
        $dll=Join-Path $probeBin "$probe.dll"
        if($probe -eq 'CausalConditionalProbe'){
            $env:OSENGINE_ARC_CONDITIONAL_V21='0'
            foreach($mode in 'legacy','enabled'){
                $env:OSENGINE_ARC_CONDITIONAL_V2=if($mode -eq 'enabled'){'1'}else{'0'}
                & $sdk $dll $native $expected (Join-Path $out "conditional-$mode.json") $mode
                if($LASTEXITCODE){throw "$mode conditional test failed"}
            }
        }else{
            $env:OSENGINE_ARC_CONDITIONAL_V2=if($Release -eq 'v2'){'1'}else{'0'}
            $env:OSENGINE_ARC_CONDITIONAL_V21=if($Release -eq 'v21'){'1'}else{'0'}
            & $sdk $dll $native $expected (Join-Path $out "ordinary-$Release.json") $Release
            if($LASTEXITCODE){throw 'Ordinary order test failed'}
            if($Release -eq 'v21'){
                & $sdk $dll $native $expected (Join-Path $out 'batch-v21.json') $Release batch
                if($LASTEXITCODE){throw 'Native worker replay failed'}
            }
        }
    }
}finally{foreach($name in $names){[Environment]::SetEnvironmentVariable($name,$saved[$name])}}
