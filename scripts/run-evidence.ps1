$ErrorActionPreference = "Stop"

New-Item -ItemType Directory -Force -Path evidence | Out-Null

$problems = @(3, 5, 6, 7, 8, 9, 10)
$allPassed = $true

foreach ($n in $problems) {
  $script = "scripts/prove-problem-$n.js"
  $outFile = "evidence/problem-$n.txt"
  Write-Host "Running $script -> $outFile ..."
  node $script 2>&1 | Tee-Object -FilePath $outFile
  if ($LASTEXITCODE -ne 0) {
    Write-Host "FAILED: $script (exit $LASTEXITCODE)" -ForegroundColor Red
    $allPassed = $false
  }
}

if (-not $allPassed) {
  throw "One or more Phase 2 proof scripts failed."
}

Write-Host "ALL PHASE 2 CONCURRENCY & SECURITY PROOFS PASSED." -ForegroundColor Green
