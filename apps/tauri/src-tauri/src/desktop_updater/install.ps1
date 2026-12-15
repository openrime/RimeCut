param(
    [Parameter(Mandatory = $true)][string]$Installer,
    [Parameter(Mandatory = $true)][string]$Staging,
    [Parameter(Mandatory = $true)][int]$ParentId,
    [Parameter(Mandatory = $true)][string]$Digest,
    [Parameter(Mandatory = $true)][string]$Destination
)
$ErrorActionPreference = 'Stop'
$log = Join-Path $Staging 'installer.log'
try {
    $parent = Get-Process -Id $ParentId -ErrorAction Stop
    # Hold the original process handle so a reused PID cannot identify a new process.
    $null = $parent.Handle
    $ready = Join-Path $Staging 'helper.ready'
    [System.IO.File]::WriteAllText("$ready.tmp", [string]$PID)
    [System.IO.File]::Move("$ready.tmp", $ready)
    if (-not $parent.WaitForExit(120000)) { throw 'Application did not exit; installation cancelled.' }
    if ((Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash -ne $Digest) {
        throw 'Installer SHA-256 verification failed.'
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
