param(
    [Parameter(Mandatory)][string]$OutputPath,
    [string]$Project = 'jasync',
    [string]$ComposeFile = (Join-Path (Split-Path -Parent $PSScriptRoot) 'compose.yaml'),
    [string]$Database = 'jasync',
    [string]$DatabaseUser = 'jasync'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'inspect-postgres-archive.ps1')
if ($Project -cnotmatch '^[a-z0-9][a-z0-9_-]{0,62}$' -or $Database -cnotmatch '^[a-z][a-z0-9_]{0,62}$' -or $DatabaseUser -cnotmatch '^[a-z][a-z0-9_]{0,62}$') { throw 'Invalid project or database identifier.' }
$destination = [IO.Path]::GetFullPath($OutputPath)
$parent = [IO.Path]::GetDirectoryName($destination)
if (-not [IO.Directory]::Exists($parent)) { throw 'Backup directory does not exist.' }
if ([IO.File]::Exists($destination) -or [IO.Directory]::Exists($destination)) { throw 'Backup destination already exists.' }
$compose = [IO.Path]::GetFullPath($ComposeFile)
if (-not [IO.File]::Exists($compose)) { throw 'Compose file does not exist.' }
$partial = Join-Path $parent ('.jasync-partial-' + [Guid]::NewGuid().ToString('N'))
$process = $null; $started = $false
try {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = 'docker'; $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
    foreach ($arg in @('compose','-p',$Project,'-f',$compose,'exec','-T','db','pg_dump','-U',$DatabaseUser,'-d',$Database,'--format=custom','--no-owner','--no-privileges')) { $info.ArgumentList.Add($arg) }
    $process = [Diagnostics.Process]::new(); $process.StartInfo = $info
    if (-not $process.Start()) { throw 'Could not start pg_dump.' }; $started = $true
    $errors = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    $options = [IO.FileStreamOptions]::new()
    $options.Mode = [IO.FileMode]::CreateNew; $options.Access = [IO.FileAccess]::Write; $options.Share = [IO.FileShare]::None
    if (-not [OperatingSystem]::IsWindows()) { $options.UnixCreateMode = [IO.UnixFileMode]::UserRead -bor [IO.UnixFileMode]::UserWrite }
    $file = [IO.File]::Open($partial,$options)
    try { $process.StandardOutput.BaseStream.CopyTo($file); $file.Flush($true) } finally { $file.Dispose() }
    $process.WaitForExit(); [void]$errors.GetAwaiter().GetResult()
    if ($process.ExitCode -ne 0) { throw "pg_dump failed with exit status $($process.ExitCode); no backup was published." }
    $input = [IO.File]::OpenRead($partial)
    try {
        $header = [byte[]]::new(5); if ($input.Read($header,0,5) -ne 5 -or [Text.Encoding]::ASCII.GetString($header) -cne 'PGDMP') { throw 'Invalid PostgreSQL archive.' }
        $expectedHash = Get-JasyncArchiveHash -Archive $input
        Test-JasyncArchiveIndex -Archive $input -Project $Project -Compose $compose
        if ((Get-JasyncArchiveHash -Archive $input) -cne $expectedHash) { throw 'Archive changed during inspection; no backup was published.' }
    } finally { $input.Dispose() }
    # File.Move refuses to replace an existing file, including one created in a race.
    [IO.File]::Move($partial,$destination)
    Write-Output "Backup created: $destination"
} finally {
    if ($null -ne $process) { if ($started -and -not $process.HasExited) { $process.Kill($true); $process.WaitForExit() }; $process.Dispose() }
    if ([IO.File]::Exists($partial)) { [IO.File]::Delete($partial) }
}
