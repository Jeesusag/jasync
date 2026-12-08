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
$operationalDump = Join-Path ([IO.Path]::GetTempPath()) "jasync-operational-test-$suffix.dump"
$invalidDump = Join-Path ([IO.Path]::GetTempPath()) "jasync-invalid-test-$suffix.dump"
$env:JASYNC_TEST_PASSWORD = $password
function DatabaseUrl([string]$project) {
    $address = docker compose -p $project -f $compose port db 5432
    if ($LASTEXITCODE -ne 0 -or $address -notmatch '^127\.0\.0\.1:(\d+)$') { throw 'Could not determine database port' }
    return "postgres://jasync_test:${password}@127.0.0.1:$($Matches[1])/jasync_test?sslmode=disable"
}
function Test-RestoredRestrictedRole([string]$project) {
    # The project and password are disposable; pass SQL through stdin only.
    "CREATE ROLE jasync_restore_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '$password';" | docker compose -p $project -f $compose exec -T db psql -U jasync_test -d postgres -v ON_ERROR_STOP=1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not create disposable restored API role' }
    $adminUrl = $env:JASYNC_TEST_DATABASE_URL
    $env:JASYNC_DATABASE_URL = $adminUrl
    try {
        go run ./cmd/jasync-admin grant-api -role jasync_restore_api
        if ($LASTEXITCODE -ne 0) { throw 'Could not grant permissions on restored database' }
        $restrictedUrl = [UriBuilder]::new($adminUrl)
        $restrictedUrl.UserName = 'jasync_restore_api'; $restrictedUrl.Password = $password
        $env:JASYNC_TEST_DATABASE_URL = $restrictedUrl.Uri.AbsoluteUri
        $env:JASYNC_RESTORE_RESTRICTED = '1'
        go test -count=1 -run '^TestRestoredSyntheticRevision$' ./internal/api
        if ($LASTEXITCODE -ne 0) { throw 'Restricted role could not verify restored revision' }
    } finally {
        $env:JASYNC_TEST_DATABASE_URL = $adminUrl
        Remove-Item Env:JASYNC_DATABASE_URL,Env:JASYNC_RESTORE_RESTRICTED -ErrorAction SilentlyContinue
    }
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
        # Verify the operational scripts against a disposable database. Restore
        # into a new database in the source project and decrypt the fixture.
        & (Join-Path $root 'scripts/backup.ps1') -OutputPath $operationalDump -Project $sourceProject -ComposeFile $compose -Database 'jasync_test' -DatabaseUser 'jasync_test'
        $refused = $false
        try { & (Join-Path $root 'scripts/backup.ps1') -OutputPath $operationalDump -Project $sourceProject -ComposeFile $compose -Database 'jasync_test' -DatabaseUser 'jasync_test' } catch { $refused = $true }
        if (-not $refused) { throw 'Backup unexpectedly overwrote an existing file' }
        $restoreName = "jasync_restore_$suffix"
        & (Join-Path $root 'scripts/restore-new-database.ps1') -BackupPath $operationalDump -TargetDatabase $restoreName -Project $sourceProject -ComposeFile $compose -DatabaseUser 'jasync_test'
        $refused = $false
        try { & (Join-Path $root 'scripts/restore-new-database.ps1') -BackupPath $operationalDump -TargetDatabase $restoreName -Project $sourceProject -ComposeFile $compose -DatabaseUser 'jasync_test' } catch { $refused = $true }
        if (-not $refused) { throw 'Restore unexpectedly replaced an existing database' }
        [IO.File]::WriteAllBytes($invalidDump, [Text.Encoding]::ASCII.GetBytes('PGDMPbroken'))
        $invalidName = "jasync_restore_bad_$suffix"
        $refused = $false
        try { & (Join-Path $root 'scripts/restore-new-database.ps1') -BackupPath $invalidDump -TargetDatabase $invalidName -Project $sourceProject -ComposeFile $compose -DatabaseUser 'jasync_test' } catch { $refused = $true }
        if (-not $refused) { throw 'Invalid archive index was unexpectedly accepted' }
        $count = docker compose -p $sourceProject -f $compose exec -T db psql -U jasync_test -d postgres -Atc "SELECT count(*) FROM pg_database WHERE datname='$invalidName'"
        if ($LASTEXITCODE -ne 0 -or $count.Trim() -cne '0') { throw 'Invalid archive created a restore database' }
        $sourceUrl = [UriBuilder]::new((DatabaseUrl $sourceProject)); $sourceUrl.Path = "/$restoreName"
        $env:JASYNC_TEST_DATABASE_URL = $sourceUrl.Uri.AbsoluteUri
        $env:JASYNC_RESTORE_TEST = '1'
        go test -count=1 -run '^TestRestoredSyntheticRevision$' ./internal/api
        if ($LASTEXITCODE -ne 0) { throw 'Operational restore verification failed' }
        go test -count=1 -run '^TestGrantAPIUsesRestrictedRole$' ./cmd/jasync-admin
        if ($LASTEXITCODE -ne 0) { throw 'Restricted API role failed on restored database' }
        Test-RestoredRestrictedRole $sourceProject
        Remove-Item Env:JASYNC_RESTORE_TEST
        $env:JASYNC_TEST_DATABASE_URL = DatabaseUrl $sourceProject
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
        go test -count=1 -run '^TestGrantAPIUsesRestrictedRole$' ./cmd/jasync-admin
        if ($LASTEXITCODE -ne 0) { throw 'Restricted API role failed on separate restored database' }
        Test-RestoredRestrictedRole $targetProject
    } finally { Pop-Location }
} finally {
    Remove-Item Env:JASYNC_TEST_DATABASE_URL,Env:JASYNC_RESTORE_TEST,Env:JASYNC_RESTORE_RESTRICTED,Env:JASYNC_DATABASE_URL -ErrorAction SilentlyContinue
    foreach ($project in @($sourceProject,$targetProject)) {
        docker compose -p $project -f $compose down --remove-orphans
        if ($LASTEXITCODE -ne 0) { Write-Warning "Could not remove temporary project $project" }
    }
    Remove-Item Env:JASYNC_TEST_PASSWORD -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $dump) { Remove-Item -LiteralPath $dump -Force }
    if (Test-Path -LiteralPath $operationalDump) { Remove-Item -LiteralPath $operationalDump -Force }
    if (Test-Path -LiteralPath $invalidDump) { Remove-Item -LiteralPath $invalidDump -Force }
}
