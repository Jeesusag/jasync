$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$compose = Join-Path $root 'compose.test.yaml'
$bytes = [byte[]]::new(24)
[System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
$password = [Convert]::ToHexString($bytes).ToLowerInvariant()
$suffix = [Guid]::NewGuid().ToString('N').Substring(0, 12)
$sourceProject = "jasync-bak-src-$suffix"
$targetProject = "jasync-bak-dst-$suffix"
$dump = Join-Path ([IO.Path]::GetTempPath()) "jasync-test-$suffix.dump"
$env:JASYNC_TEST_PASSWORD = $password
function DatabaseUrl([string]$project) {
    $address = docker compose -p $project -f $compose port db 5432
    if ($LASTEXITCODE -ne 0 -or $address -notmatch '^127\.0\.0\.1:(\d+)$') { throw 'Could not determine database port' }
    return "postgres://jasync_test:${password}@127.0.0.1:$($Matches[1])/jasync_test?sslmode=disable"
}
try {
    foreach ($project in @($sourceProject,$targetProject)) {
        docker compose -p $project -f $compose up -d --wait
        if ($LASTEXITCODE -ne 0) { throw 'Could not start isolated database' }
    }
    $env:JASYNC_TEST_DATABASE_URL = DatabaseUrl $sourceProject
    Push-Location (Join-Path $root 'server')
    try {
        $env:JASYNC_DATABASE_URL = $env:JASYNC_TEST_DATABASE_URL
        go run ./cmd/jasync-admin migrate
        if ($LASTEXITCODE -ne 0) { throw 'Could not migrate disposable database' }
        Remove-Item Env:JASYNC_DATABASE_URL
        go test -count=1 -run '^TestHTTPWithPostgresSyntheticClients$' ./internal/api
        if ($LASTEXITCODE -ne 0) { throw 'Could not seed synthetic revision' }
        $source = docker compose -p $sourceProject -f $compose ps -q db
        $target = docker compose -p $targetProject -f $compose ps -q db
        if (-not $source -or -not $target) { throw 'Missing test container' }
        docker exec $source pg_dump -U jasync_test -d jasync_test -Fc -f /tmp/jasync-synthetic.dump
        if ($LASTEXITCODE -ne 0) { throw 'Backup failed' }
        docker cp "${source}:/tmp/jasync-synthetic.dump" $dump
        if ($LASTEXITCODE -ne 0) { throw 'Could not copy synthetic dump' }
        docker cp $dump "${target}:/tmp/jasync-synthetic.dump"
        if ($LASTEXITCODE -ne 0) { throw 'Could not copy dump to restore container' }
        docker exec $target pg_restore -U jasync_test -d jasync_test --no-owner --exit-on-error /tmp/jasync-synthetic.dump
        if ($LASTEXITCODE -ne 0) { throw 'Restore failed' }
        $env:JASYNC_TEST_DATABASE_URL = DatabaseUrl $targetProject
        $env:JASYNC_RESTORE_TEST = '1'
        go test -count=1 -v -run '^TestRestoredSyntheticRevision$' ./internal/api
        if ($LASTEXITCODE -ne 0) { throw 'Restored data verification failed' }
    } finally { Pop-Location }
} finally {
    Remove-Item Env:JASYNC_TEST_DATABASE_URL,Env:JASYNC_RESTORE_TEST,Env:JASYNC_DATABASE_URL -ErrorAction SilentlyContinue
    foreach ($project in @($sourceProject,$targetProject)) {
        docker compose -p $project -f $compose down --remove-orphans
        if ($LASTEXITCODE -ne 0) { Write-Warning "Could not remove temporary project $project" }
    }
    Remove-Item Env:JASYNC_TEST_PASSWORD -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $dump) { Remove-Item -LiteralPath $dump -Force }
}
