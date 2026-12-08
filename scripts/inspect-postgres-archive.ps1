function Get-JasyncArchiveHash {
    param([Parameter(Mandatory)][IO.Stream]$Archive)
    if (-not $Archive.CanRead -or -not $Archive.CanSeek) { throw 'Archive stream must be readable and seekable.' }
    $hash = [Security.Cryptography.SHA256]::Create()
    try { $Archive.Position = 0; return [Convert]::ToHexString($hash.ComputeHash($Archive)) } finally { $hash.Dispose() }
}

function Test-JasyncArchiveIndex {
    param([Parameter(Mandatory)][IO.Stream]$Archive, [Parameter(Mandatory)][string]$Project, [Parameter(Mandatory)][string]$Compose)
    if (-not $Archive.CanRead -or -not $Archive.CanSeek) { throw 'Archive stream must be readable and seekable.' }
    $process = $null; $started = $false
    try {
        $info = [Diagnostics.ProcessStartInfo]::new()
        $info.FileName = 'docker'; $info.UseShellExecute = $false
        $info.RedirectStandardInput = $true; $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
        foreach ($arg in @('compose','-p',$Project,'-f',$Compose,'exec','-T','db','pg_restore','--list')) { $info.ArgumentList.Add($arg) }
        $process = [Diagnostics.Process]::new(); $process.StartInfo = $info
        if (-not $process.Start()) { throw 'Could not start archive inspection.' }; $started = $true
        $stdout = $process.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
        $stderr = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        $copyFailed = $false
        try { $Archive.Position = 0; $Archive.CopyTo($process.StandardInput.BaseStream) } catch { $copyFailed = $true } finally { $process.StandardInput.Close() }
        $process.WaitForExit(); [void]$stdout.GetAwaiter().GetResult(); [void]$stderr.GetAwaiter().GetResult()
        if ($copyFailed -or $process.ExitCode -ne 0) { throw 'PostgreSQL archive index inspection failed.' }
    } finally {
        if ($null -ne $process) { if ($started -and -not $process.HasExited) { $process.Kill($true); $process.WaitForExit() }; $process.Dispose() }
    }
}
