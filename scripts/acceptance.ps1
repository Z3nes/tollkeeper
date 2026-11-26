# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Zekeriye Enes Akçimen
# Runs acceptance steps sequentially and writes logs under runs\acceptance\<timestamp>\.
# Usage (from repository root):  powershell -ExecutionPolicy Bypass -File scripts\acceptance.ps1 -Project "C:\Projects\my-site"
param(
  [string]$Project = 'C:\Projects\my-site'
)
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
chcp 65001 > $null
Set-Location -Path (Split-Path -Parent $PSScriptRoot)
$stamp = Get-Date -Format 'yyyy-MM-dd_HH-mm-ss'
$out = Join-Path 'runs\acceptance' $stamp
New-Item -ItemType Directory -Force -Path $out | Out-Null
$summary = Join-Path $out 'summary.txt'
"Acceptance run $stamp" | Set-Content -Encoding utf8 $summary

$goal = 'Make one small accessibility improvement to an existing link without changing the layout. Run the configured Host verification.'
$steps = @(
  @{ name = '1-doctor';      cmd = 'npm run doctor' },
  @{ name = '2-demo';        cmd = 'node --disable-warning=ExperimentalWarning --test --test-name-pattern="scripted native demo" test/native-run.test.ts' },
  @{ name = '3-conformance'; cmd = 'node --disable-warning=ExperimentalWarning scripts/native-sandbox-conformance.ts --profile all' },
  @{ name = '4-live-1';      cmd = "npm start -- run --project `"$Project`" --goal `"$goal`" --ceo antigravity-gemini --live" }
)

foreach ($s in $steps) {
  $log = Join-Path $out ($s.name + '.log')
  $t0 = Get-Date
  Write-Host "==> $($s.name) started ($($t0.ToString('HH:mm:ss')))" -ForegroundColor Cyan
  cmd.exe /d /c "$($s.cmd) 2>&1" | Tee-Object -FilePath $log
  $code = $LASTEXITCODE
  $dur = [int]((Get-Date) - $t0).TotalSeconds
  $line = "{0}  exit={1}  {2}s" -f $s.name, $code, $dur
  Add-Content -Encoding utf8 $summary $line
  Write-Host "<== $line" -ForegroundColor ($(if ($code -eq 0) { 'Green' } else { 'Yellow' }))
}
Add-Content -Encoding utf8 $summary 'DONE'
Write-Host "Done. Summary: $summary" -ForegroundColor Green
