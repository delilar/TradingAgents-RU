param()
$ErrorActionPreference='Stop'
$w=(Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$r=Join-Path $w 'outputs/TradingAgents-RU'
$d=Join-Path $w 'work/arc/conditional-v2-runs'
$b=Join-Path $d 'bin'
$a=Get-Content (Join-Path $d 'build-annex.json') -Raw|ConvertFrom-Json
if((Get-FileHash (Join-Path $d 'protocol.json')).Hash.ToLower() -ne $a.protocol_sha256){throw 'Protocol changed'}
foreach($p in $a.repo_pins.PSObject.Properties){if((Get-FileHash (Join-Path $r $p.Name)).Hash.ToLower() -ne $p.Value){throw "Runner pin changed: $($p.Name)"}}
if((Get-FileHash (Join-Path $b 'OsEngine.dll')).Hash.ToLower() -ne $a.native_sha256){throw 'Native DLL changed'}
if((Get-FileHash (Join-Path $b 'OsEngine.exe')).Hash.ToLower() -ne $a.native_exe_sha256){throw 'Native EXE changed'}
if(Test-Path (Join-Path $d 'native-conditional-trace.jsonl')){throw 'Existing trace would break fresh provenance'}
if(Test-Path (Join-Path $d 'baseline-attempt-start.json')){throw 'Attempt already started'}
$p=Get-Content (Join-Path $d 'protocol.json') -Raw|ConvertFrom-Json
foreach($v in $p.source_pin.PSObject.Properties){if((Get-FileHash (Join-Path $b $v.Name)).Hash -ne $v.Value){throw "Source changed: $($v.Name)"}}
if(@(Get-NetTCPConnection -State Listen -LocalPort $p.ports.dedicated -ErrorAction SilentlyContinue).Count){throw 'Dedicated port occupied before start'}
$expectedExe=Join-Path $b 'OsEngine.exe'
if(@(Get-Process -Name OsEngine -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $expectedExe}).Count){throw 'Refusing duplicate isolated tester; no process started'}
$amend=Get-Content (Join-Path $d 'operational-amendment-01.json') -Raw|ConvertFrom-Json
if((Get-FileHash $PSCommandPath).Hash.ToLower() -ne $amend.replacement_launcher_sha256){throw 'Replacement launcher drift'}
if((Get-FileHash (Join-Path $d 'build-annex.json')).Hash.ToLower() -ne $amend.prior_annex_sha256){throw 'Original annex drift'}
$sdk=Join-Path $w 'work/osengine-tls-local/dotnet-sdk'
$env:DOTNET_ROOT=$sdk
$env:DOTNET_ROOT_X64=$sdk
$env:OSENGINE_ARC_CANDLE_MARKET_SLIPPAGE_V1='1'
$env:OSENGINE_ARC_CONDITIONAL_V2='1'
$env:OSENGINE_ARC_STOP_PROFIT_TRACE_V1=Join-Path $d 'native-conditional-trace.jsonl'
$child=Start-Process -FilePath (Join-Path $b 'OsEngine.exe') -WorkingDirectory $b -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $d 'startup.out.log') -RedirectStandardError (Join-Path $d 'startup.err.log')
$child.Id|Set-Content (Join-Path $d 'initial-process-id.txt')
"Started isolated historical tester process: $($child.Id)"

