$ErrorActionPreference = "Stop"

$REPO_ROOT = (Resolve-Path "$PSScriptRoot\..\..").Path
. "$REPO_ROOT\scripts\ci-android-env-win.ps1"
$ARTIFACT_DIR = if ($env:RIMECUT_ARTIFACT_DIR) { $env:RIMECUT_ARTIFACT_DIR } else { Join-Path $REPO_ROOT "ci-delivery\android" }
$RESULTS_DIR = if ($env:RIMECUT_E2E_RESULTS) { $env:RIMECUT_E2E_RESULTS } else { Join-Path $REPO_ROOT "e2e-results\android" }
$AVD_NAME = if ($env:RIMECUT_ANDROID_AVD) { $env:RIMECUT_ANDROID_AVD } else { "rimecut-api36" }
$SDK_ROOT = $env:ANDROID_SDK_ROOT
$JAVA_ROOT = $env:JAVA_HOME
$DEVICE_PORT = 4445
$PORT = $null
$EMULATOR_PORT = 5554
$EMULATOR_SERIAL = "emulator-$EMULATOR_PORT"
$BOOT_TIMEOUT = if ($env:RIMECUT_ANDROID_BOOT_TIMEOUT) { [int]$env:RIMECUT_ANDROID_BOOT_TIMEOUT } else { 300 }
$WEBDRIVER_TIMEOUT = if ($env:RIMECUT_E2E_TIMEOUT) { [int]$env:RIMECUT_E2E_TIMEOUT } else { 180 }
$SHOW_EMULATOR = $env:RIMECUT_ANDROID_SHOW_EMULATOR -eq "1"
$PACKAGE_ID = "com.rimecut.app"
$ACTIVITY = "$PACKAGE_ID/.MainActivity"
$PINNED_NODE_VERSION = "v24.18.1"
$PINNED_NODE_SHA256 = "ac51903c4c111815d52280b1fdcc8da067cbb37e2fe1a765097b85c3292c8582"
$EMULATOR_PROCESS = $null
$EMULATOR_RUNTIME_DIR = $null
$EMULATOR_STDOUT = $null
$EMULATOR_STDERR = $null
$DEVICE_READY = $false

$ADB = Join-Path $SDK_ROOT "platform-tools\adb.exe"
$EMULATOR = Join-Path $SDK_ROOT "emulator\emulator.exe"

# Keep hashing independent of PowerShell module auto-loading on shell runners.
function Get-Sha256FileHash {
    param([Parameter(Mandatory = $true)][string]$Path)

    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $sha256 = [System.Security.Cryptography.SHA256]::Create()
        try {
            $hashBytes = $sha256.ComputeHash($stream)
        } finally {
            $sha256.Dispose()
        }
    } finally {
        $stream.Dispose()
    }

    return [System.BitConverter]::ToString($hashBytes).Replace("-", "").ToLowerInvariant()
}

function Get-VerifiedNodeRuntime {
    $cacheBase = Join-Path $env:LOCALAPPDATA "rimecut-ci-tools"
    $nodeDir = Join-Path $cacheBase "$PINNED_NODE_VERSION-win-x64"
    $nodeExe = Join-Path $nodeDir "node.exe"
    if (Test-Path $nodeExe) {
        $cachedHash = Get-Sha256FileHash -Path $nodeExe
        if ($cachedHash -eq $PINNED_NODE_SHA256) { return $nodeExe }
        Remove-Item -Force $nodeExe
    }

    New-Item -ItemType Directory -Path $nodeDir -Force | Out-Null
    $download = "$nodeExe.download-$PID"
    try {
        Invoke-WebRequest -Uri "https://nodejs.org/dist/$PINNED_NODE_VERSION/win-x64/node.exe" -OutFile $download -UseBasicParsing
        $actual = Get-Sha256FileHash -Path $download
        if ($actual -ne $PINNED_NODE_SHA256) { throw "Node.js checksum mismatch: $actual" }
        Move-Item -Force $download $nodeExe
    } finally {
        Remove-Item -Force $download -ErrorAction SilentlyContinue
    }
    return $nodeExe
}

function Invoke-Adb {
    & $ADB -s $EMULATOR_SERIAL @args
    if ($LASTEXITCODE -ne 0) { throw "adb command failed: adb -s $EMULATOR_SERIAL $args" }
}

function Invoke-AdbProbe {
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = "SilentlyContinue"
    try {
        return @(& $ADB -s $EMULATOR_SERIAL @args 2>$null)
    } finally {
        $ErrorActionPreference = $savedPreference
    }
}

function Save-AndroidDiagnostics {
    if (-not $script:DEVICE_READY) { return }
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = "SilentlyContinue"
    & $ADB -s $EMULATOR_SERIAL devices -l | Set-Content (Join-Path $RESULTS_DIR "adb-devices.log")
    & $ADB -s $EMULATOR_SERIAL shell dumpsys activity activities | Set-Content (Join-Path $RESULTS_DIR "activity-dump.log")
    & $ADB -s $EMULATOR_SERIAL shell dumpsys window windows | Set-Content (Join-Path $RESULTS_DIR "window-dump.log")
    & $ADB -s $EMULATOR_SERIAL logcat -d -v threadtime | Set-Content (Join-Path $RESULTS_DIR "logcat.log")
    & $ADB -s $EMULATOR_SERIAL shell screencap -p /sdcard/rimecut-e2e.png | Out-Null
    & $ADB -s $EMULATOR_SERIAL pull /sdcard/rimecut-e2e.png (Join-Path $RESULTS_DIR "emulator-final.png") | Add-Content (Join-Path $RESULTS_DIR "cleanup.log")
    $ErrorActionPreference = $savedPreference
}

function Wait-FileUnlocked {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [int]$TimeoutSeconds = 15
    )

    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        if (-not (Test-Path -LiteralPath $Path)) { return $true }
        try {
            $stream = [System.IO.File]::Open(
                $Path,
                [System.IO.FileMode]::Open,
                [System.IO.FileAccess]::Read,
                [System.IO.FileShare]::None
            )
            $stream.Dispose()
            return $true
        } catch {
            Start-Sleep -Milliseconds 250
        }
    } while ([DateTime]::UtcNow -lt $deadline)

    return $false
}

function Copy-EmulatorLog {
    param(
        [string]$Source,
        [Parameter(Mandatory = $true)][string]$Destination
    )

    if (-not $Source -or -not (Test-Path -LiteralPath $Source)) { return $true }
    if (-not (Wait-FileUnlocked -Path $Source)) {
        "emulator log remained locked: $Source" | Add-Content (Join-Path $RESULTS_DIR "cleanup.log")
        return $false
    }

    try {
        Copy-Item -LiteralPath $Source -Destination $Destination -Force -ErrorAction Stop
        return $true
    } catch {
        "unable to copy emulator log $Source`: $($_.Exception.Message)" | Add-Content (Join-Path $RESULTS_DIR "cleanup.log")
        return $false
    }
}

function Get-OwnedEmulatorChildren {
    param([Parameter(Mandatory = $true)][int]$LauncherProcessId)

    $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $LauncherProcessId" -ErrorAction SilentlyContinue)
    return @($children | Where-Object {
        $commandLine = [string]$_.CommandLine
        $isQemu = $_.Name -like "qemu-system-*.exe"
        $ownsAvd = $commandLine.Contains("-avd $AVD_NAME")
        $ownsPort = $commandLine.Contains("-port $EMULATOR_PORT")
        $isQemu -and $ownsAvd -and $ownsPort
    })
}

function Stop-OwnedEmulatorChildren {
    param([Parameter(Mandatory = $true)][int]$LauncherProcessId)

    foreach ($child in @(Get-OwnedEmulatorChildren -LauncherProcessId $LauncherProcessId)) {
        taskkill /F /T /PID $child.ProcessId 2>&1 | Out-Null
        "stopped owned emulator child: $($child.ProcessId)" | Add-Content (Join-Path $RESULTS_DIR "cleanup.log")
    }
}

function Start-IsolatedAdbServer {
    $stdoutPath = Join-Path $RESULTS_DIR "adb-server.log"
    $stderrPath = Join-Path $RESULTS_DIR "adb-server.stderr.log"
    $process = Start-Process -FilePath $ADB -ArgumentList @("start-server") -PassThru -WindowStyle Hidden -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath
    try {
        if (-not $process.WaitForExit(15000)) {
            taskkill /F /T /PID $process.Id 2>&1 | Out-Null
            throw "timed out starting the ADB server"
        }
        $process.Refresh()
        $exitCode = $process.ExitCode
        if ($null -ne $exitCode -and $exitCode -ne 0) {
            throw "failed to start the ADB server with exit code $exitCode"
        }
    } finally {
        $process.Dispose()
    }
}

function Stop-AdbServers {
    $servers = @(Get-CimInstance Win32_Process -Filter "Name = 'adb.exe'" -ErrorAction SilentlyContinue | Where-Object {
        ([string]$_.CommandLine).Contains("fork-server server")
    })
    foreach ($server in $servers) {
        taskkill /F /T /PID $server.ProcessId 2>&1 | Out-Null
        "stopped ADB server: $($server.ProcessId)" | Add-Content (Join-Path $RESULTS_DIR "cleanup.log")
    }
}

function Cleanup {
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = "SilentlyContinue"
    Save-AndroidDiagnostics
    if ($script:DEVICE_READY) {
        if ($script:PORT) {
            & $ADB -s $EMULATOR_SERIAL forward --remove tcp:$($script:PORT) | Out-Null
        }
        & $ADB -s $EMULATOR_SERIAL shell am force-stop $PACKAGE_ID | Out-Null
    }
    if (Test-Path $ADB) {
        & $ADB -s $EMULATOR_SERIAL emu kill | Out-Null
    }

    if ($script:EMULATOR_PROCESS) {
        $launcherProcessId = $script:EMULATOR_PROCESS.Id
        Stop-OwnedEmulatorChildren -LauncherProcessId $launcherProcessId
        $emulatorExited = $script:EMULATOR_PROCESS.HasExited
        if (-not $emulatorExited) {
            $emulatorExited = $script:EMULATOR_PROCESS.WaitForExit(15000)
        }
        if (-not $emulatorExited) {
            taskkill /F /T /PID $launcherProcessId 2>&1 | Out-Null
            $emulatorExited = $script:EMULATOR_PROCESS.WaitForExit(15000)
        }
        Stop-OwnedEmulatorChildren -LauncherProcessId $launcherProcessId
        if (-not $emulatorExited) {
            "emulator launcher did not exit: $launcherProcessId" | Add-Content (Join-Path $RESULTS_DIR "cleanup.log")
        }
        $script:EMULATOR_PROCESS.Dispose()
        $script:EMULATOR_PROCESS = $null
    }

    Stop-AdbServers

    $stdoutCopied = Copy-EmulatorLog -Source $script:EMULATOR_STDOUT -Destination (Join-Path $RESULTS_DIR "emulator.log")
    $stderrCopied = Copy-EmulatorLog -Source $script:EMULATOR_STDERR -Destination (Join-Path $RESULTS_DIR "emulator.stderr.log")
    if ($script:EMULATOR_RUNTIME_DIR -and $stdoutCopied -and $stderrCopied) {
        Remove-Item -LiteralPath $script:EMULATOR_RUNTIME_DIR -Recurse -Force -ErrorAction SilentlyContinue
    } elseif ($script:EMULATOR_RUNTIME_DIR) {
        "emulator runtime logs retained: $($script:EMULATOR_RUNTIME_DIR)" | Add-Content (Join-Path $RESULTS_DIR "cleanup.log")
    }
    "cleanup completed" | Add-Content (Join-Path $RESULTS_DIR "cleanup.log")
    $ErrorActionPreference = $savedPreference
}

Get-Process -Name emulator,qemu-system-x86_64 -ErrorAction SilentlyContinue |
    Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2
Remove-Item -Path $RESULTS_DIR -Recurse -Force -ErrorAction SilentlyContinue
if (Test-Path $RESULTS_DIR) { throw "unable to clear previous Android E2E results: $RESULTS_DIR" }
New-Item -ItemType Directory -Path $RESULTS_DIR -Force | Out-Null
Set-Content -Path (Join-Path $RESULTS_DIR "cleanup.log") -Value "cleanup started"

$exitCode = 1
try {
    if (-not $env:CI_COMMIT_SHA) { throw "CI_COMMIT_SHA is required" }
    if (-not $env:CI_PIPELINE_ID) { throw "CI_PIPELINE_ID is required" }
    if (-not (Test-Path $JAVA_ROOT)) { throw "JAVA_HOME does not exist: $JAVA_ROOT" }
    if (-not (Test-Path $ADB)) { throw "adb does not exist: $ADB" }
    if (-not (Test-Path $EMULATOR)) { throw "emulator does not exist: $EMULATOR" }
    $NODE_EXECUTABLE = Get-VerifiedNodeRuntime
    Start-IsolatedAdbServer

    & bun "$REPO_ROOT\scripts\ci-artifacts.mjs" verify --directory $ARTIFACT_DIR --platform android --commit $env:CI_COMMIT_SHA --pipeline $env:CI_PIPELINE_ID
    if ($LASTEXITCODE -ne 0) { throw "artifact verification failed" }
    $APK_PATH = (& bun "$REPO_ROOT\scripts\ci-artifacts.mjs" path --directory $ARTIFACT_DIR --platform android --commit $env:CI_COMMIT_SHA --pipeline $env:CI_PIPELINE_ID --role apk | Select-Object -Last 1)
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $APK_PATH)) { throw "APK artifact lookup failed" }

    $availableAvds = @(& $EMULATOR -list-avds)
    if ($availableAvds -notcontains $AVD_NAME) { throw "required Android AVD is missing: $AVD_NAME" }

    $existingEmulators = @(& $ADB devices | Select-String '^emulator-\d+\s' | ForEach-Object { ($_.Line -split '\s+')[0] })
    foreach ($serial in $existingEmulators) {
        & $ADB -s $serial emu kill | Out-Null
    }
    if ($existingEmulators.Count -gt 0) { Start-Sleep -Seconds 5 }

    $emulatorArguments = @(
        "-avd", $AVD_NAME,
        "-port", "$EMULATOR_PORT",
        "-no-audio",
        "-no-boot-anim",
        "-no-snapshot-load",
        "-no-snapshot-save",
        "-wipe-data",
        "-gpu", "swiftshader",
        "-memory", "4096",
        "-partition-size", "2047"
    )
    if (-not $SHOW_EMULATOR) {
        $emulatorArguments += "-no-window"
    }
    $runtimeLogRoot = if ($env:RIMECUT_ANDROID_RUNTIME_LOGS) {
        $env:RIMECUT_ANDROID_RUNTIME_LOGS
    } else {
        Join-Path ([System.IO.Path]::GetTempPath()) "rimecut-android-e2e"
    }
    $runtimeLogId = if ($env:CI_JOB_ID) { $env:CI_JOB_ID } else { "$PID" }
    $EMULATOR_RUNTIME_DIR = Join-Path $runtimeLogRoot "$runtimeLogId-$PID"
    $EMULATOR_STDOUT = Join-Path $EMULATOR_RUNTIME_DIR "emulator.log"
    $EMULATOR_STDERR = Join-Path $EMULATOR_RUNTIME_DIR "emulator.stderr.log"
    New-Item -ItemType Directory -Path $EMULATOR_RUNTIME_DIR -Force | Out-Null
    $emulatorStart = @{
        FilePath = $EMULATOR
        ArgumentList = $emulatorArguments
        PassThru = $true
        RedirectStandardOutput = $EMULATOR_STDOUT
        RedirectStandardError = $EMULATOR_STDERR
    }
    if (-not $SHOW_EMULATOR) {
        $emulatorStart.WindowStyle = "Hidden"
    }
    $EMULATOR_PROCESS = Start-Process @emulatorStart

    $booted = $false
    $launcherExitWithoutChildSeconds = 0
    for ($elapsed = 0; $elapsed -lt $BOOT_TIMEOUT; $elapsed++) {
        if ($EMULATOR_PROCESS.HasExited) {
            $ownedChildren = @(Get-OwnedEmulatorChildren -LauncherProcessId $EMULATOR_PROCESS.Id)
            if ($ownedChildren.Count -eq 0) {
                $launcherExitWithoutChildSeconds++
                if ($launcherExitWithoutChildSeconds -ge 5) {
                    throw "Android emulator exited before boot completed"
                }
            } else {
                $launcherExitWithoutChildSeconds = 0
            }
        }
        $state = (Invoke-AdbProbe get-state | Select-Object -Last 1)
        if ($state -eq "device") {
            $DEVICE_READY = $true
            $bootCompleted = (Invoke-AdbProbe shell getprop sys.boot_completed | Select-Object -Last 1)
            if ($bootCompleted) { $bootCompleted = $bootCompleted.Trim() }
            if ($bootCompleted -eq "1") {
                $booted = $true
                break
            }
        }
        Start-Sleep -Seconds 1
    }
    if (-not $booted) { throw "timed out waiting for Android emulator boot" }
    Start-Sleep -Seconds 45

    Invoke-Adb shell input keyevent 82
    Invoke-Adb logcat -c
    Invoke-Adb install -r -t -g $APK_PATH
    Invoke-Adb shell pm clear $PACKAGE_ID
    $PORT = (Invoke-Adb forward tcp:0 tcp:$DEVICE_PORT | Select-Object -Last 1)
    if (-not $PORT) { throw "adb did not return an allocated WebDriver port" }
    $PORT = [int]$PORT.Trim()
    Invoke-Adb shell am force-stop $PACKAGE_ID
    Invoke-Adb shell am start -W -n $ACTIVITY | Set-Content (Join-Path $RESULTS_DIR "activity-start.log")

    $ready = $false
    for ($elapsed = 0; $elapsed -lt $WEBDRIVER_TIMEOUT; $elapsed++) {
        try {
            $status = Invoke-WebRequest -Uri "http://127.0.0.1:$PORT/status" -UseBasicParsing -TimeoutSec 2
            $status.Content | Set-Content (Join-Path $RESULTS_DIR "webdriver-status.json")
            $ready = $true
            break
        } catch {}
        Start-Sleep -Seconds 1
    }
    if (-not $ready) { throw "timed out waiting for Android WebDriver" }

    $env:RIMECUT_E2E_FIXTURES = Join-Path $REPO_ROOT "tests\ui_automation\fixtures"
    $env:RIMECUT_E2E_RESULTS = $RESULTS_DIR
    $env:RIMECUT_E2E_PLATFORM = "android"
    $env:RIMECUT_E2E_PORT = "$PORT"
    $env:RIMECUT_E2E_SINGLE_SESSION = "1"
    $env:BASE_URL = "http://tauri.localhost"
    Push-Location (Join-Path $REPO_ROOT "tests\ui_automation")
    try {
        & bun install --frozen-lockfile
        if ($LASTEXITCODE -ne 0) { throw "E2E dependency installation failed" }
        & $NODE_EXECUTABLE .\node_modules\@wdio\cli\bin\wdio.js run wdio.conf.ts
        if ($LASTEXITCODE -ne 0) { throw "WebdriverIO failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
    $exitCode = 0
} catch {
    Write-Error $_
} finally {
    Cleanup
}

exit $exitCode
