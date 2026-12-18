$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $repoRoot

Write-Host "=== 1. Checking git working tree is clean ==="
$dirty = git status --porcelain
if ($dirty) {
  Write-Host $dirty -ForegroundColor Red
  throw "Working tree is not clean. Commit or clean untracked files before creating the bundle."
}

Write-Host "=== 2. Verifying .gitignore covers node_modules and .env ==="
$gi = Get-Content .gitignore
if (-not ($gi -contains "node_modules/") -and -not ($gi -contains "node_modules")) {
  throw ".gitignore does not exclude node_modules"
}
if (-not ($gi -contains ".env")) {
  throw ".gitignore does not exclude .env"
}
$trackedSensitive = git ls-files node_modules .env
if ($trackedSensitive) {
  Write-Host $trackedSensitive -ForegroundColor Red
  throw "Sensitive/ignored files are tracked in git!"
}

Write-Host "=== 3. Secret sanity check across git history ==="
$secretHits = git log -p | Select-String -Pattern "sk_live_|pk_live_|whsec_(?!local_dev)|mongodb\+srv://|-----BEGIN (RSA|EC|PRIVATE) KEY" -CaseSensitive
if ($secretHits) {
  Write-Host "WARNING: Potential secrets found in git history:" -ForegroundColor Yellow
  $secretHits | Select-Object -First 10 | ForEach-Object { Write-Host $_.Line }
} else {
  Write-Host "No production secrets or private keys found in git history."
}

$bundlePath = Join-Path (Split-Path $repoRoot -Parent) "RaviRanjan.bundle"
Write-Host "=== 4. Creating bundle at $bundlePath ==="
git bundle create $bundlePath --all
if ($LASTEXITCODE -ne 0) { throw "git bundle create failed" }

git bundle verify $bundlePath
if ($LASTEXITCODE -ne 0) { throw "git bundle verify failed" }

$sizeBytes = (Get-Item $bundlePath).Length
$sizeMb = [math]::Round($sizeBytes / 1MB, 3)
Write-Host "Bundle size: $sizeBytes bytes ($sizeMb MB)"
if ($sizeBytes -ge 10MB) {
  throw "Bundle exceeds 10 MB Google Form upload limit ($sizeMb MB)"
}

Write-Host "=== 5. Cloning bundle into temp folder and running npm install + npm test ==="
$tempClone = Join-Path $env:TEMP ("qb-bundle-verify-" + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
try {
  git clone $bundlePath $tempClone
  if ($LASTEXITCODE -ne 0) { throw "git clone from bundle failed" }

  Push-Location $tempClone
  npm install
  if ($LASTEXITCODE -ne 0) { throw "npm install in cloned repo failed" }

  npm test
  if ($LASTEXITCODE -ne 0) { throw "npm test in cloned repo failed" }
  Pop-Location
} finally {
  Pop-Location -ErrorAction SilentlyContinue
  if (Test-Path $tempClone) {
    Remove-Item -Recurse -Force $tempClone -ErrorAction SilentlyContinue
  }
}

Write-Host "BUNDLE VERIFIED OK: $bundlePath ($sizeMb MB)" -ForegroundColor Green
