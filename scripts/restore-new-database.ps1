param(
    [Parameter(Mandatory)][string]$BackupPath,
    [Parameter(Mandatory)][string]$TargetDatabase,
    [string]$Project = 'jasync',
    [string]$ComposeFile = (Join-Path (Split-Path -Parent $PSScriptRoot) 'compose.yaml'),
    [string]$DatabaseUser = 'jasync'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'inspect-postgres-archive.ps1')
if ($Project -cnotmatch '^[a-z0-9][a-z0-9_-]{0,62}$' -or $TargetDatabase -cnotmatch '^jasync_restore_[a-z0-9_]{1,45}$' -or $DatabaseUser -cnotmatch '^[a-z][a-z0-9_]{0,62}$') { throw 'Invalid project, database user, or restore database name.' }
$archive = [IO.Path]::GetFullPath($BackupPath); $compose = [IO.Path]::GetFullPath($ComposeFile)
if (-not [IO.File]::Exists($archive) -or -not [IO.File]::Exists($compose)) { throw 'Backup or Compose file does not exist.' }
$input = [IO.File]::OpenRead($archive)
$process = $null; $started = $false; $created = $false
try {
    $header = [byte[]]::new(5); if ($input.Read($header,0,5) -ne 5 -or [Text.Encoding]::ASCII.GetString($header) -cne 'PGDMP') { throw 'Invalid PostgreSQL archive.' }
    function Get-ArchiveHash([IO.Stream]$Stream) {
        $hash = [Security.Cryptography.SHA256]::Create()
        try { $Stream.Position = 0; return [Convert]::ToHexString($hash.ComputeHash($Stream)) } finally { $hash.Dispose() }
    }
    $expectedHash = Get-ArchiveHash $input
    Test-JasyncArchiveIndex -Archive $input -Project $Project -Compose $compose
    if ((Get-ArchiveHash $input) -cne $expectedHash) { throw 'Archive changed during inspection; no database was created.' }
    # createdb fails if the name already exists. Never restore over an existing database.
    & docker compose -p $Project -f $compose exec -T db createdb -U $DatabaseUser --template=template0 $TargetDatabase
    if ($LASTEXITCODE -ne 0) { throw 'Could not create a new restore database; no existing database was replaced.' }
    $created = $true
    if ((Get-ArchiveHash $input) -cne $expectedHash) { throw 'Archive changed before restore.' }
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = 'docker'; $info.UseShellExecute = $false
    $info.RedirectStandardInput = $true; $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
    foreach ($arg in @('compose','-p',$Project,'-f',$compose,'exec','-T','db','pg_restore','-U',$DatabaseUser,'-d',$TargetDatabase,'--no-owner','--no-privileges','--exit-on-error')) { $info.ArgumentList.Add($arg) }
    $process = [Diagnostics.Process]::new(); $process.StartInfo = $info
    if (-not $process.Start()) { throw 'Could not start pg_restore.' }; $started = $true
    $output = $process.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null); $errors = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    $input.Position = 0; $input.CopyTo($process.StandardInput.BaseStream); $process.StandardInput.Close()
    $process.WaitForExit(); [void]$errors.GetAwaiter().GetResult(); [void]$output.GetAwaiter().GetResult()
    if ($process.ExitCode -ne 0) { throw "pg_restore failed with exit status $($process.ExitCode)." }
    if ((Get-ArchiveHash $input) -cne $expectedHash) { throw 'Archive changed during restore.' }
    Write-Output "Backup restored into separate database: $TargetDatabase"
} catch {
    if ($created) { throw "Restore failed. The new database '$TargetDatabase' was left in place for inspection. $($_.Exception.Message)" }
    throw
} finally {
    if ($null -ne $process) { if ($started -and -not $process.HasExited) { $process.Kill($true); $process.WaitForExit() }; $process.Dispose() }
    $input.Dispose()
}
