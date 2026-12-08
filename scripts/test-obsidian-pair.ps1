# Interactive synthetic test. No real vault content or credentials are used.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$project = 'jasync-pair-it-' + [Guid]::NewGuid().ToString('N').Substring(0,12)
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
$env:JASYNC_ALLOWED_ORIGIN = 'app://obsidian.md'
$env:COMPOSE_PROGRESS = 'plain'
try {
    docker compose -p $project -f $base -f $override up -d --wait db
    if ($LASTEXITCODE -ne 0) { throw 'Could not start disposable database' }
    "CREATE ROLE jasync_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '$apiPassword';" | docker compose -p $project -f $base -f $override exec -T db psql -U jasync -d jasync -v ON_ERROR_STOP=1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not create disposable API role' }
    docker compose -p $project -f $base -f $override up -d --build --wait
    if ($LASTEXITCODE -ne 0) { throw 'Could not start disposable Compose project' }
    $db = docker compose -p $project -f $base -f $override ps -q db
    $address = docker compose -p $project -f $base -f $override port api 8787
    if (-not $db -or $LASTEXITCODE -ne 0 -or $address -notmatch '^127\.0\.0\.1:(\d+)$') { throw 'Unexpected test project state' }
    $port = $Matches[1]
    # An all-zero, publicly known invitation is safe only inside this isolated test.
    $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([byte[]]::new(32))).ToLowerInvariant()
    $sql = "INSERT INTO vaults(id) VALUES('81000000-0000-4000-8000-000000000001'); INSERT INTO devices(id,vault_id,token_hash) VALUES('82000000-0000-4000-8000-000000000001','81000000-0000-4000-8000-000000000001',decode(repeat('01',32),'hex')); INSERT INTO pairing_codes(code_hash,vault_id,issued_by,expires_at) VALUES(decode('$hash','hex'),'81000000-0000-4000-8000-000000000001','82000000-0000-4000-8000-000000000001',clock_timestamp()+interval '10 minutes');"
    docker exec $db psql -U jasync -d jasync -v ON_ERROR_STOP=1 -c $sql | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not create synthetic invitation' }
    Write-Output "SYNTHETIC_TEST_URL=http://127.0.0.1:$port"
    Write-Output 'Synthetic test ready. Send an empty line to stop.'
    [Console]::ReadLine() | Out-Null
} finally {
    docker compose -p $project -f $base -f $override down --remove-orphans
    if ($LASTEXITCODE -ne 0) { Write-Warning "Could not remove temporary project $project" }
    Remove-Item Env:JASYNC_PG_PASSWORD_FILE,Env:JASYNC_DB_URL_FILE,Env:JASYNC_API_DB_URL_FILE,Env:JASYNC_API_DB_ROLE,Env:JASYNC_IMAGE,Env:JASYNC_ALLOWED_ORIGIN,Env:COMPOSE_PROGRESS -ErrorAction SilentlyContinue
    foreach ($file in @($pgFile,$urlFile,$apiUrlFile)) { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force } }
    if (Test-Path -LiteralPath $folder) { Remove-Item -LiteralPath $folder }
}
