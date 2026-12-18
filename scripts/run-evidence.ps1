$ErrorActionPreference = "Continue"

New-Item -ItemType Directory -Force -Path evidence | Out-Null

$problems = @(3, 5, 6, 7, 8, 9, 10)
$failed = @()

foreach ($n in $problems) {
  $script = "scripts/prove-problem-$n.js"
  $outFile = "evidence/problem-$n.txt"
  Write-Host "Running $script -> $outFile ..."
  cmd /c "node $script 2>&1" | Tee-Object -FilePath $outFile
  if ($LASTEXITCODE -ne 0) {
    Write-Host "FAILED: $script (exit $LASTEXITCODE)" -ForegroundColor Red
    $failed += $script
  }
}

if ($failed.Count -gt 0) {
  Write-Host ("FAILED SCRIPTS: " + ($failed -join ", ")) -ForegroundColor Red
  exit 1
}

Write-Host "ALL PHASE 2 CONCURRENCY & SECURITY PROOFS PASSED." -ForegroundColor Green
