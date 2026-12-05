$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$bytes = [byte[]]::new(24)
[System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
$password = [Convert]::ToHexString($bytes).ToLowerInvariant()
$project = 'jasync-it-' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
$compose = Join-Path $root 'compose.test.yaml'
$env:JASYNC_TEST_PASSWORD = $password
try {
    docker compose -p $project -f $compose up -d --wait
    if ($LASTEXITCODE -ne 0) { throw 'Failed to start disposable PostgreSQL' }
    $address = docker compose -p $project -f $compose port db 5432
    if ($LASTEXITCODE -ne 0 -or $address -notmatch '^127\.0\.0\.1:(\d+)$') { throw 'Could not determine the test database port' }
    $port = $Matches[1]
    $env:JASYNC_TEST_DATABASE_URL = "postgres://jasync_test:${password}@127.0.0.1:${port}/jasync_test?sslmode=disable"
    Push-Location (Join-Path $root 'server')
    try {
        $env:JASYNC_DATABASE_URL = $env:JASYNC_TEST_DATABASE_URL
        go run ./cmd/jasync-admin migrate
        if ($LASTEXITCODE -ne 0) { throw 'Could not migrate disposable database' }
        Remove-Item Env:JASYNC_DATABASE_URL
        go test -count=1 -v ./migrations
        if ($LASTEXITCODE -ne 0) { throw 'Migration integration tests failed' }
        go test -count=1 -v ./internal/store
        if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL integration tests failed' }
        go test -count=1 -v ./internal/api
        if ($LASTEXITCODE -ne 0) { throw 'HTTP PostgreSQL integration tests failed' }
        go test -count=1 -v ./cmd/jasync-admin
        if ($LASTEXITCODE -ne 0) { throw 'Bootstrap integration tests failed' }
    } finally { Pop-Location }
} finally {
    Remove-Item Env:JASYNC_TEST_DATABASE_URL,Env:JASYNC_DATABASE_URL -ErrorAction SilentlyContinue
    docker compose -p $project -f $compose down --remove-orphans
    if ($LASTEXITCODE -ne 0) { Write-Warning "Could not remove temporary project $project" }
    Remove-Item Env:JASYNC_TEST_PASSWORD -ErrorAction SilentlyContinue
}
