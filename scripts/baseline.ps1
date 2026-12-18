$ErrorActionPreference = "Continue"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $repoRoot
New-Item -ItemType Directory -Force -Path evidence | Out-Null

# Read current .env values so we derive a separate DB name for the baseline worktree
$envMap = @{}
if (Test-Path ".env") {
  Get-Content ".env" | ForEach-Object {
    if ($_ -match '^\s*([^#=]+?)\s*=\s*(.+?)\s*$') {
      $envMap[$matches[1]] = $matches[2]
    }
  }
}

$headMongoUri = if ($envMap.ContainsKey("MONGO_URI")) { $envMap["MONGO_URI"] } else { "mongodb://localhost:27017/quickbasket?replicaSet=rs0&directConnection=true" }
$baselineMongoUri = $headMongoUri -replace '/quickbasket(\?|$)', '/quickbasket_baseline$1'
if ($baselineMongoUri -eq $headMongoUri) {
  $baselineMongoUri = $headMongoUri -replace '/([^/?]+)(\?|$)', '/$1_baseline$2'
}
$redisUrl = if ($envMap.ContainsKey("REDIS_URL")) { $envMap["REDIS_URL"] } else { "redis://localhost:6379" }

$baselineDir = Join-Path (Split-Path $repoRoot -Parent) "qb-baseline"

Write-Host "=== 1. Setting up git worktree of 08baccd at $baselineDir ==="
if (Test-Path $baselineDir) {
  git worktree remove $baselineDir --force 2>$null
  if (Test-Path $baselineDir) { Remove-Item -Recurse -Force $baselineDir }
}
git worktree add --detach $baselineDir 08baccd
if ($LASTEXITCODE -ne 0) { throw "Failed to create baseline git worktree" }

$baselineProc = $null
$headProc = $null
try {
  @(
    "PORT=4001"
    "MONGO_URI=$baselineMongoUri"
    "JWT_SECRET=change-me-local-dev"
    "GATEWAY_WEBHOOK_SECRET=whsec_local_dev"
    "DELIVERY_RADIUS_KM=8"
    "REDIS_URL=$redisUrl"
  ) | Set-Content -Path (Join-Path $baselineDir ".env") -Encoding ascii

  Write-Host "=== 2. Installing baseline dependencies & seeding $baselineMongoUri ==="
  Push-Location $baselineDir
  npm install
  if ($LASTEXITCODE -ne 0) { throw "Baseline npm install failed" }
  npm run seed
  if ($LASTEXITCODE -ne 0) { throw "Baseline npm run seed failed" }
  Pop-Location

  Write-Host "=== 3. Capturing baseline explain() -> evidence/explain-before.txt ==="
  $env:MONGO_URI = $baselineMongoUri
  cmd /c "node scripts/explain.js --mode before 2>&1" | Tee-Object -FilePath "evidence/explain-before.txt"
  Remove-Item Env:MONGO_URI -ErrorAction SilentlyContinue

  Write-Host "=== 4. Running baseline server (port 4001) + npm run bench -> evidence/bench-before.txt ==="
  $baselineProc = Start-Process -FilePath "node" -ArgumentList "src/server.js" -WorkingDirectory $baselineDir -PassThru -NoNewWindow
  $ready = $false
  for ($i = 0; $i -lt 40; $i++) {
    try {
      $h = Invoke-RestMethod "http://localhost:4001/health" -TimeoutSec 2
      if ($h.ok) { $ready = $true; break }
    } catch {
      Start-Sleep -Milliseconds 300
    }
  }
  if (-not $ready) { throw "Baseline server did not start on port 4001" }
  $env:BASE_URL = "http://localhost:4001"
  cmd /c "npm run bench 2>&1" | Tee-Object -FilePath "evidence/bench-before.txt"
  Remove-Item Env:BASE_URL -ErrorAction SilentlyContinue
  Stop-Process -Id $baselineProc.Id -Force -ErrorAction SilentlyContinue
  $baselineProc = $null

  # Drop baseline database so disk space stays tidy
  node -e "const m=require('mongoose');m.connect(process.argv[1]).then(async()=>{await m.connection.db.dropDatabase();await m.disconnect();})" "$baselineMongoUri"
} finally {
  if ($baselineProc) { Stop-Process -Id $baselineProc.Id -Force -ErrorAction SilentlyContinue }
  Pop-Location -ErrorAction SilentlyContinue
  git worktree remove $baselineDir --force 2>$null
  if (Test-Path $baselineDir) { Remove-Item -Recurse -Force $baselineDir -ErrorAction SilentlyContinue }
}

Write-Host "=== 5. Ensuring HEAD database is seeded & indexes synced ==="
node scripts/migrate-step7-orders.js
node scripts/migrate-phase1e-ledger-wallet-indexes.js

Write-Host "=== 6. Capturing HEAD explain() -> evidence/explain-after.txt ==="
cmd /c "node scripts/explain.js --mode after 2>&1" | Tee-Object -FilePath "evidence/explain-after.txt"

# Start HEAD server on dedicated port 4002 so we don't clash with anything on 4000
Write-Host "=== 7. Running HEAD bench (Redis ON, port 4002) -> evidence/bench-after.txt ==="
$env:PORT = "4002"
$headProc = Start-Process -FilePath "node" -ArgumentList "src/server.js" -WorkingDirectory $repoRoot -PassThru -NoNewWindow
Remove-Item Env:PORT -ErrorAction SilentlyContinue
$headReady = $false
for ($i = 0; $i -lt 40; $i++) {
  try {
    $h = Invoke-RestMethod "http://localhost:4002/health" -TimeoutSec 2
    if ($h.ok) { $headReady = $true; break }
  } catch {
    Start-Sleep -Milliseconds 300
  }
}
if (-not $headReady) {
  if ($headProc) { Stop-Process -Id $headProc.Id -Force -ErrorAction SilentlyContinue }
  throw "HEAD server did not start on port 4002"
}

try {
  $env:BASE_URL = "http://localhost:4002"
  cmd /c "npm run bench 2>&1" | Tee-Object -FilePath "evidence/bench-after.txt"

  Write-Host "=== 8. Stopping Redis & running HEAD bench (Redis OFF) -> evidence/bench-after-no-redis.txt ==="
  $redisMode = "none"
  $dockerCmd = Get-Command docker -ErrorAction SilentlyContinue
  $dockerRedis = $null
  if ($dockerCmd) {
    $dockerRedis = (docker ps --format "{{.Names}}" 2>$null | Select-String -Pattern "redis" | Select-Object -First 1).Line
  }
  if ($dockerRedis) {
    $redisMode = "docker"
    docker stop $dockerRedis | Out-Null
  } else {
    $redisMode = "wsl"
    wsl -d Ubuntu -- service redis-server stop
  }
  Start-Sleep -Seconds 2
  node -e "const n=require('net');const s=n.connect(6379,'127.0.0.1',()=>{console.log('WARN: 6379 still listening');s.end();});s.on('error',()=>console.log('Confirmed Redis is DOWN on 6379'));"

  try {
    cmd /c "npm run bench 2>&1" | Tee-Object -FilePath "evidence/bench-after-no-redis.txt"
  } finally {
    Write-Host "=== 9. Restarting Redis ($redisMode) ==="
    if ($redisMode -eq "docker" -and $dockerRedis) {
      docker start $dockerRedis | Out-Null
    } elseif ($redisMode -eq "wsl") {
      wsl -d Ubuntu -- service redis-server start
    }
    Start-Sleep -Seconds 1
  }
} finally {
  Remove-Item Env:BASE_URL -ErrorAction SilentlyContinue
  if ($headProc) { Stop-Process -Id $headProc.Id -Force -ErrorAction SilentlyContinue }
}

Write-Host "=== 10. Summary Table ==="
node scripts/summary.js
