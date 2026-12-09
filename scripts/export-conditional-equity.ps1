param([Parameter(Mandatory)][string]$ArcDirectory)
$ErrorActionPreference = 'Stop'
$output = Join-Path $PSScriptRoot '../docs/evidence'
Add-Type -AssemblyName System.Windows.Forms.DataVisualization
Add-Type -AssemblyName System.Drawing
$chart = New-Object System.Windows.Forms.DataVisualization.Charting.Chart
$chart.Width = 1250
$chart.Height = 710
$chart.BackColor = 'White'
$colors = @{legacy='#5B6475'; v2='#007466'; 'v2.1'='#BB6214'}
$seriesLabels = @{legacy='Native v1'; v2='Conditional v2'; 'v2.1'='Conditional v2.1'}
$rows = [System.Collections.Generic.List[object]]::new()
try {
    foreach ($role in 'baseline','stress') {
        $area = $chart.ChartAreas.Add($role)
        $area.AxisY.Title = 'Equity (RUB)'
        $area.AxisY.IsStartedFromZero = $false
        $area.AxisY.LabelStyle.Format = 'N0'
        $area.AxisY.MajorGrid.LineColor = 'Gainsboro'
        $area.AxisX.MajorGrid.Enabled = $false
        $area.AxisX.LabelStyle.Format = 'MMM'
        $legend = $chart.Legends.Add($role)
        $legend.DockedToChartArea = $role
        $legend.IsDockedInsideChartArea = $false
        $legend.Docking = 'Top'
        $legend.Title = if ($role -eq 'baseline') {'Baseline: zero slippage'} else {'Stress: three adverse ticks'}
    }
    foreach ($release in 'v2','v21') {
        $path = Join-Path $ArcDirectory "conditional-$release-runs/comparison-full.json"
        $pin = Get-Content -Raw (Join-Path $output "conditional-$release-historical-comparison.json") | ConvertFrom-Json
        if ((Get-FileHash -LiteralPath $path).Hash -ne $pin.full_report_sha256) { throw 'Comparison hash mismatch' }
        $report = Get-Content -Raw -LiteralPath $path | ConvertFrom-Json
        foreach ($role in 'baseline','stress') {
            $pair = $report.comparisons.$role
            $runs = [ordered]@{}
            if ($release -eq 'v2') { $runs['legacy'] = $pair.v1; $runs['v2'] = $pair.v2 }
            else { $runs['v2.1'] = $pair.v2 }
            foreach ($version in $runs.Keys) {
                $run = $runs[$version]
                $series = $chart.Series.Add("$role-$version")
                $series.ChartArea = $role
                $series.Legend = $role
                $series.LegendText = $seriesLabels[$version]
                $series.ChartType = 'Line'
                $series.XValueType = 'DateTime'
                $series.BorderWidth = 2
                $series.Color = [System.Drawing.ColorTranslator]::FromHtml($colors[$version])
                foreach ($point in $run.points) {
                    $time = [DateTimeOffset]::Parse($point.time, [cultureinfo]::InvariantCulture)
                    $x = $time.ToOffset([TimeSpan]::FromHours(3)).DateTime.ToOADate()
                    [void]$series.Points.AddXY($x, [double]$point.equity)
                    $rows.Add([pscustomobject][ordered]@{
                        model=$version; scenario=$role; run=$run.run; time_utc=$time.UtcDateTime.ToString('o')
                        mark_basis=$point.mark_basis; mark=$point.mark; shares=$point.shares; cash=$point.cash
                        market_value=$point.market_value; realized_net=$point.realized_pnl
                        unrealized=$point.unrealized_pnl; fees=$point.fees; equity=$point.equity
                        drawdown_percent=$point.drawdown_percent
                    })
                }
            }
        }
    }
    if ($rows.Count -ne 1500) { throw 'Expected 250 mark/cutoff points for each of six trajectories' }
    $yMin = [math]::Floor(($rows | Measure-Object equity -Minimum).Minimum / 100) * 100
    $yMax = [math]::Ceiling(($rows | Measure-Object equity -Maximum).Maximum / 100) * 100
    foreach ($area in $chart.ChartAreas) { $area.AxisY.Minimum=$yMin; $area.AxisY.Maximum=$yMax }
    $localCulture = [Threading.Thread]::CurrentThread.CurrentCulture
    try {
        [Threading.Thread]::CurrentThread.CurrentCulture = [cultureinfo]::InvariantCulture
        $rows | Export-Csv -NoTypeInformation -Encoding UTF8 (Join-Path $output 'conditional-candle-equity.csv')
    } finally { [Threading.Thread]::CurrentThread.CurrentCulture = $localCulture }
    $chart.SaveImage((Join-Path $output 'conditional-candle-equity.png'),'Png')
} finally { $chart.Dispose() }
