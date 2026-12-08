$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$project = 'jasync-compose-it-' + [Guid]::NewGuid().ToString('N').Substring(0,12)
$folder = Join-Path ([IO.Path]::GetTempPath()) $project
$passwordBytes = [byte[]]::new(24)
[System.Security.Cryptography.RandomNumberGenerator]::Fill($passwordBytes)
$password = [Convert]::ToHexString($passwordBytes).ToLowerInvariant()
$apiPasswordBytes = [byte[]]::new(24)
[System.Security.Cryptography.RandomNumberGenerator]::Fill($apiPasswordBytes)
$apiPassword = [Convert]::ToHexString($apiPasswordBytes).ToLowerInvariant()
$apiUrlFile = Join-Path $folder 'api-database-url'
$pgFile = Join-Path $folder 'postgres-password'
$urlFile = Join-Path $folder 'database-url'
$base = Join-Path $root 'compose.yaml'
$override = Join-Path $root 'compose.verify.yaml'
New-Item -ItemType Directory -Path $folder -ErrorAction Stop | Out-Null
[IO.File]::WriteAllText($pgFile,$password,[Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText($urlFile,"postgres://jasync:${password}@db:5432/jasync?sslmode=disable",[Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText($apiUrlFile,"postgres://jasync_api:${apiPassword}@db:5432/jasync?sslmode=disable",[Text.UTF8Encoding]::new($false))
$env:JASYNC_API_DB_URL_FILE = $apiUrlFile
$env:JASYNC_API_DB_ROLE = 'jasync_api'
$env:JASYNC_PG_PASSWORD_FILE = $pgFile
$env:JASYNC_DB_URL_FILE = $urlFile
$env:JASYNC_IMAGE = "${project}:0.1.0-alpha"
try {
    docker compose -p $project -f $base -f $override up -d --wait db
    if ($LASTEXITCODE -ne 0) { throw 'Could not start disposable database' }
    "CREATE ROLE jasync_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '$apiPassword';" | docker compose -p $project -f $base -f $override exec -T db psql -U jasync -d jasync -v ON_ERROR_STOP=1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not create disposable API role' }
    docker compose -p $project -f $base -f $override up -d --build --wait
    if ($LASTEXITCODE -ne 0) { throw 'Could not start disposable Compose project' }
    $address = docker compose -p $project -f $base -f $override port api 8787
    if ($LASTEXITCODE -ne 0 -or $address -notmatch '^127\.0\.0\.1:(\d+)$') { throw 'Unexpected API bind address' }
    $apiUrl = "http://127.0.0.1:$($Matches[1])/readyz"
    if ((Invoke-WebRequest -Uri $apiUrl -TimeoutSec 5).StatusCode -ne 204) { throw 'Readiness failed' }
    $db = docker compose -p $project -f $base -f $override ps -q db
    $api = docker compose -p $project -f $base -f $override ps -q api
    if (-not $db -or -not $api) { throw 'Missing test container' }
    $dbPorts = docker port $db
    if ($LASTEXITCODE -ne 0 -or $dbPorts) { throw 'Database unexpectedly publishes a port' }
    $user = docker inspect --format '{{.Config.User}}' $api
    if ($LASTEXITCODE -ne 0 -or $user -ne '65532:65532') { throw 'API is not configured as non-root' }
    docker compose -p $project -f $base -f $override restart api
    if ($LASTEXITCODE -ne 0) { throw 'API restart failed' }
    $address = docker compose -p $project -f $base -f $override port api 8787
    if ($LASTEXITCODE -ne 0 -or $address -notmatch '^127\.0\.0\.1:(\d+)$') { throw 'Unexpected API bind address after restart' }
    $apiUrl = "http://127.0.0.1:$($Matches[1])/readyz"
    $ready = $false
    for ($i=0; $i -lt 15; $i++) {
        try { if ((Invoke-WebRequest -Uri $apiUrl -TimeoutSec 2).StatusCode -eq 204) { $ready = $true; break } } catch { Start-Sleep -Seconds 1 }
    }
    if (-not $ready) { throw 'API did not recover after restart' }
    Write-Output 'Compose verification passed: migration, readiness, loopback, non-root, API restart.'
} finally {
    docker compose -p $project -f $base -f $override down --remove-orphans
    if ($LASTEXITCODE -ne 0) { Write-Warning "Could not remove temporary project $project" }
    Remove-Item Env:JASYNC_PG_PASSWORD_FILE,Env:JASYNC_DB_URL_FILE,Env:JASYNC_API_DB_URL_FILE,Env:JASYNC_API_DB_ROLE,Env:JASYNC_IMAGE -ErrorAction SilentlyContinue
    foreach ($file in @($pgFile,$urlFile,$apiUrlFile)) { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force } }
    if (Test-Path -LiteralPath $folder) { Remove-Item -LiteralPath $folder }
}
