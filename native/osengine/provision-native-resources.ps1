param(
    [Parameter(Mandatory)][string]$SourceBin,
    [Parameter(Mandatory)][string]$EngineBin,
    [switch]$Check
)
$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath $SourceBin).Path
$bin = (Resolve-Path -LiteralPath $EngineBin).Path
if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw "Source binary directory unavailable: $source" }
if (-not (Test-Path -LiteralPath $bin -PathType Container)) { throw "Engine binary directory unavailable: $bin" }

$required = [ordered]@{
    'Wiki/moex_iss_securities.md' = 'MoexDataServer'
    'Wiki/tinvest_securities.md' = 'TInvest'
    'Wiki/alor_securities.md' = 'Alor'
    'Wiki/qscalp_securities.md' = 'QscalpMarketDepth'
    'Images/InstructionPosts/GreenPostCollection.png' = 'InstructionPost'
}
# Validate all sources and existing destinations before writing. Do not copy unrelated data or settings.
$files = foreach ($entry in $required.GetEnumerator()) {
    $path = Join-Path $source $entry.Key
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Required $($entry.Value) native resource not found: $path" }
    $records = $null; $collectedAt = $null
    if ($entry.Value -eq 'InstructionPost') {
        $bytes = [IO.File]::ReadAllBytes($path)
        if ($bytes.Length -lt 24 -or [Convert]::ToHexString($bytes, 0, 8) -cne '89504E470D0A1A0A' -or
            [Text.Encoding]::ASCII.GetString($bytes, 12, 4) -cne 'IHDR') { throw "Required native resource invalid PNG: $path" }
    } else {
        $content = [IO.File]::ReadAllText($path)
        $metadata = [regex]::Match($content, '(?m)^\x60\x60\x60json\s*\r?\n(?<body>[\s\S]+?)\r?\n\x60\x60\x60\s*$')
        $rows = [regex]::Match($content, '(?m)^\x60\x60\x60jsonl\s*\r?\n(?<body>[\s\S]+?)\r?\n\x60\x60\x60\s*$')
        if (-not $metadata.Success -or -not $rows.Success) { throw "Required $($entry.Value) Wiki JSON/JSONL blocks missing: $path" }
        $head = $metadata.Groups['body'].Value | ConvertFrom-Json -ErrorAction Stop
        if ($head.connector -cne $entry.Value -or [string]::IsNullOrWhiteSpace($head.collectedAt) -or $head.source -cne 'server_instance_get_securities') {
            throw "Required $($entry.Value) Wiki metadata identity invalid: $path"
        }
        $lines = @($rows.Groups['body'].Value -split '\r?\n' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        if ($lines.Count -eq 0) { throw "Required $($entry.Value) Wiki has no securities: $path" }
        $json = '[' + [string]::Join(',', $lines) + ']'
        $doc = [Text.Json.JsonDocument]::Parse($json)
        try {
            if ($doc.RootElement.GetArrayLength() -ne $lines.Count) { throw "Required $($entry.Value) Wiki record count invalid: $path" }
            foreach ($row in $doc.RootElement.EnumerateArray()) {
                if ($row.ValueKind -ne [Text.Json.JsonValueKind]::Object) { throw "Required $($entry.Value) Wiki has non-object record: $path" }
            }
        } finally { $doc.Dispose() }
        $records = $lines.Count; $collectedAt = $head.collectedAt
    }
    $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
    $destination = Join-Path $bin $entry.Key
    if (Test-Path -LiteralPath $destination) {
        if (-not (Test-Path -LiteralPath $destination -PathType Leaf) -or
            (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $hash) {
            throw "Existing $($entry.Value) native resource differs; explicit source review required: $destination"
        }
    } elseif ($Check) {
        throw "Required $($entry.Value) native resource target not found: $destination"
    }
    [pscustomobject]@{ Resource=$entry.Value; Source=$path; Path=$destination; SHA256=$hash; Records=$records; CollectedAt=$collectedAt }
}
if (-not $Check) {
    foreach ($file in $files) {
        New-Item -ItemType Directory -Path (Split-Path -Parent $file.Path) -Force | Out-Null
        if (-not (Test-Path -LiteralPath $file.Path -PathType Leaf)) {
            $staged = $file.Path + '.' + [Guid]::NewGuid().ToString('N') + '.partial'
            try {
                [IO.File]::Copy($file.Source, $staged, $false)
                if ((Get-FileHash -LiteralPath $staged -Algorithm SHA256).Hash -ne $file.SHA256) {
                    throw "Native resource changed during copy: $($file.Source)"
                }
                try { [IO.File]::Move($staged, $file.Path) }
                catch [IO.IOException] { if (-not [IO.File]::Exists($file.Path)) { throw } }
            } finally {
                if ([IO.File]::Exists($staged)) { [IO.File]::Delete($staged) }
            }
        }
        if ((Get-FileHash -LiteralPath $file.Path -Algorithm SHA256).Hash -ne $file.SHA256) { throw "Native resource provisioning checksum mismatch: $($file.Path)" }
    }
}
$files | Select-Object Resource,Path,SHA256,Records,CollectedAt
