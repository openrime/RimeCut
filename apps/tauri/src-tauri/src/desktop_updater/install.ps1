param(
    [Parameter(Mandatory = $true)][string]$Installer,
    [Parameter(Mandatory = $true)][string]$Staging,
    [Parameter(Mandatory = $true)][int]$ParentId,
    [Parameter(Mandatory = $true)][string]$Digest,
    [Parameter(Mandatory = $true)][string]$Destination
)
$ErrorActionPreference = 'Stop'
$log = Join-Path $Staging 'installer.log'

function Get-ApplicationProcesses([string]$Name, [string]$Executable) {
    foreach ($candidate in [System.Diagnostics.Process]::GetProcessesByName($Name)) {
        try {
            # Retain the original handle before checking identity; never terminate a reused PID.
            $null = $candidate.Handle
            if (-not $candidate.HasExited -and [string]::Equals(
                $candidate.MainModule.FileName, $Executable, [System.StringComparison]::OrdinalIgnoreCase
            )) {
                $candidate
                continue
            }
        } catch {
            # A process may exit while being inspected. Other inspection failures must block installation.
            if (-not $candidate.HasExited) { throw }
        }
        $candidate.Dispose()
    }
}

try {
    $parent = Get-Process -Id $ParentId -ErrorAction Stop
    # Hold the original process handle so a reused PID cannot identify a new process.
    $null = $parent.Handle
    $executable = $parent.MainModule.FileName
    $processName = $parent.ProcessName
    if (-not [string]::Equals(
        [System.IO.Path]::GetDirectoryName($executable), [System.IO.Path]::GetFullPath($Destination),
        [System.StringComparison]::OrdinalIgnoreCase
    )) { throw 'Application executable does not match the installation directory.' }
    $ready = Join-Path $Staging 'helper.ready'
    $grace = [System.Diagnostics.Stopwatch]::StartNew()
    [System.IO.File]::WriteAllText("$ready.tmp", [string]$PID)
    [System.IO.File]::Move("$ready.tmp", $ready)

    # Wait for every instance of this installed executable, including survivors after the parent exits.
    do {
        $running = @(Get-ApplicationProcesses $processName $executable)
        if ($running.Count -eq 0 -and $parent.HasExited) { break }
        $remaining = 5000 - $grace.ElapsedMilliseconds
        if ($remaining -le 0) { break }
        foreach ($process in $running) { $process.Dispose() }
        Start-Sleep -Milliseconds ([int][Math]::Min(100, $remaining))
    } while ($true)

    # Include the held parent even if it disappeared from a process enumeration snapshot.
    if (-not $parent.HasExited -and $running.Id -notcontains $parent.Id) { $running += $parent }
    try {
        foreach ($process in $running) {
            if (-not $process.HasExited) {
                try { $process.Kill() } catch { if (-not $process.HasExited) { throw } }
            }
        }
        $termination = [System.Diagnostics.Stopwatch]::StartNew()
        foreach ($process in $running) {
            $remaining = [Math]::Max(0, 5000 - $termination.ElapsedMilliseconds)
            if (-not $process.WaitForExit([int]$remaining)) {
                throw "Application process $($process.Id) did not terminate; installation cancelled."
            }
        }
    } finally {
        foreach ($process in $running) {
            if (-not [object]::ReferenceEquals($process, $parent)) { $process.Dispose() }
        }
    }
    if ((Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash -ne $Digest) {
        throw 'Installer SHA-256 verification failed.'
    }
    $remainingProcesses = @(Get-ApplicationProcesses $processName $executable)
    try {
        if (-not $parent.HasExited -or $remainingProcesses.Count -ne 0) {
            throw 'Application is still running; installation cancelled.'
        }
    } finally {
        foreach ($process in $remainingProcesses) { $process.Dispose() }
    }
    # Tauri NSIS passive mode, relaunch after installation, preserve the current install directory.
    # NSIS requires /D to be last and its path to be unquoted.
    $setup = Start-Process -FilePath $Installer -ArgumentList @('/P', '/UPDATE', '/R', "/D=$Destination") -PassThru
    $setup.WaitForExit()
    if ($setup.ExitCode -ne 0) { throw "Installer exited with code $($setup.ExitCode)." }
    # Staging is the native-created temporary directory, never a renderer-supplied path.
    Remove-Item -LiteralPath $Staging -Recurse -Force
} catch {
    $_ | Out-String | Set-Content -LiteralPath $log -Encoding UTF8
    exit 1
}
