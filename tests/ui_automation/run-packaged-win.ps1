$ErrorActionPreference = "Stop"

$REPO_ROOT = (Resolve-Path "$PSScriptRoot\..\..").Path
$ARTIFACT_DIR = if ($env:RIMECUT_ARTIFACT_DIR) { $env:RIMECUT_ARTIFACT_DIR } else { Join-Path $REPO_ROOT "ci-delivery\windows" }
$RESULTS_DIR = if ($env:RIMECUT_E2E_RESULTS) { $env:RIMECUT_E2E_RESULTS } else { Join-Path $REPO_ROOT "e2e-results\windows" }
$PORT = 4445
$TIMEOUT = if ($env:RIMECUT_E2E_TIMEOUT) { [int]$env:RIMECUT_E2E_TIMEOUT } else { 180 }
$APP_PROCESS = $null
$TEST_ROOT = Join-Path $env:TEMP "rimecut-packaged-e2e-$([System.IO.Path]::GetRandomFileName())"
$INSTALL_DIR = Join-Path $TEST_ROOT "install"
$MSI_PATH = $null
$PINNED_NODE_VERSION = "v24.18.1"
$PINNED_NODE_SHA256 = "ac51903c4c111815d52280b1fdcc8da067cbb37e2fe1a765097b85c3292c8582"
$API_PACKAGE_DIR = Join-Path $REPO_ROOT "packages\api"
$HEADLESS_CONTRACT_ENTRY = Join-Path $API_PACKAGE_DIR "dist\headless\index.js"
$UI_AUTOMATION_DIR = Join-Path $REPO_ROOT "tests\ui_automation"

function Get-VerifiedNodeRuntime {
    $cacheBase = Join-Path $env:LOCALAPPDATA "rimecut-ci-tools"
    $nodeDir = Join-Path $cacheBase "$PINNED_NODE_VERSION-win-x64"
    $nodeExe = Join-Path $nodeDir "node.exe"
    if (Test-Path $nodeExe) {
        $cachedHash = (Get-FileHash -Path $nodeExe -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($cachedHash -eq $PINNED_NODE_SHA256) { return $nodeExe }
        Remove-Item -Force $nodeExe
    }

    New-Item -ItemType Directory -Path $nodeDir -Force | Out-Null
    $download = "$nodeExe.download-$PID"
    try {
        Invoke-WebRequest -Uri "https://nodejs.org/dist/$PINNED_NODE_VERSION/win-x64/node.exe" -OutFile $download -UseBasicParsing
        $actual = (Get-FileHash -Path $download -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $PINNED_NODE_SHA256) { throw "Node.js checksum mismatch: $actual" }
        Move-Item -Force $download $nodeExe
    } finally {
        Remove-Item -Force $download -ErrorAction SilentlyContinue
    }
    return $nodeExe
}

function Assert-HeadlessContractArtifact {
    if (-not (Test-Path -LiteralPath $HEADLESS_CONTRACT_ENTRY)) {
        throw "@rimecut/api headless build artifact is missing: $HEADLESS_CONTRACT_ENTRY. The packaged E2E job must consume the build-plugins artifact (packages/api/dist) so the Windows specs run against the built SDK instead of skipping them."
    }
}

function Connect-HeadlessContract {
    # The Windows specs import `@rimecut/api/headless` at runtime. The test
    # workspace is not a root workspace member, so install its entry point
    # explicitly from the verified build artifact instead of a registry copy.
    $scopeDir = Join-Path $UI_AUTOMATION_DIR "node_modules\@rimecut"
    New-Item -ItemType Directory -Path $scopeDir -Force | Out-Null
    $link = Join-Path $scopeDir "api"
    if (Test-Path -LiteralPath $link) {
        $existing = Get-Item -LiteralPath $link -Force
        if ($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
            [System.IO.Directory]::Delete($link, $false)
        } else {
            Remove-Item -LiteralPath $link -Recurse -Force
        }
    }
    New-Item -ItemType Junction -Path $link -Target $API_PACKAGE_DIR | Out-Null
}

function Stop-RimeCut {
    if ($script:APP_PROCESS -and -not $script:APP_PROCESS.HasExited) {
        taskkill /F /T /PID $script:APP_PROCESS.Id 2>&1 | Out-Null
        $script:APP_PROCESS.WaitForExit(10000) | Out-Null
    }
    $script:APP_PROCESS = $null
}

function Remove-ExistingRimeCutMsi {
    $uninstallRoots = @(
        "Registry::HKEY_LOCAL_MACHINE\Software\Microsoft\Windows\CurrentVersion\Uninstall",
        "Registry::HKEY_LOCAL_MACHINE\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
    )
    foreach ($root in $uninstallRoots) {
        if (-not (Test-Path $root)) { continue }
        foreach ($entry in Get-ChildItem $root -ErrorAction SilentlyContinue) {
            $displayName = (Get-ItemProperty $entry.PSPath -Name DisplayName -ErrorAction SilentlyContinue).DisplayName
            if ($displayName -ne "RimeCut" -or $entry.PSChildName -notmatch '^\{[0-9A-Fa-f-]+\}$') { continue }
            $process = Start-Process -FilePath "msiexec.exe" -ArgumentList "/x", $entry.PSChildName, "/qn", "/norestart" -Wait -PassThru -WindowStyle Hidden
            if ($process.ExitCode -notin @(0, 1605, 1614)) {
                throw "failed to remove existing RimeCut MSI $($entry.PSChildName): exit code $($process.ExitCode)"
            }
        }
    }
}

function Cleanup {
    $savedPreference = $ErrorActionPreference
    $ErrorActionPreference = "SilentlyContinue"
    Stop-RimeCut
    if ($script:MSI_PATH -and (Test-Path $script:MSI_PATH)) {
        $uninstallLog = Join-Path $RESULTS_DIR "uninstall.log"
        $process = Start-Process -FilePath "msiexec.exe" -ArgumentList "/x", "`"$script:MSI_PATH`"", "/qn", "/norestart", "/L*v", "`"$uninstallLog`"" -Wait -PassThru -WindowStyle Hidden
        "uninstaller exit code: $($process.ExitCode)" | Add-Content (Join-Path $RESULTS_DIR "cleanup.log")
    }
    Remove-Item -Recurse -Force $TEST_ROOT
    "cleanup completed" | Add-Content (Join-Path $RESULTS_DIR "cleanup.log")
    $ErrorActionPreference = $savedPreference
}

New-Item -ItemType Directory -Path $RESULTS_DIR -Force | Out-Null
New-Item -ItemType Directory -Path $TEST_ROOT -Force | Out-Null
Set-Content -Path (Join-Path $RESULTS_DIR "cleanup.log") -Value "cleanup started"

$e2eStartedAt = Get-Date
$exitCode = 1
try {
    if (-not $env:CI_COMMIT_SHA) { throw "CI_COMMIT_SHA is required" }
    if (-not $env:CI_PIPELINE_ID) { throw "CI_PIPELINE_ID is required" }
    $NODE_EXECUTABLE = Get-VerifiedNodeRuntime

    & bun "$REPO_ROOT\scripts\ci-artifacts.mjs" verify --directory $ARTIFACT_DIR --platform windows --commit $env:CI_COMMIT_SHA --pipeline $env:CI_PIPELINE_ID
    if ($LASTEXITCODE -ne 0) { throw "artifact verification failed" }
    $script:MSI_PATH = (& bun "$REPO_ROOT\scripts\ci-artifacts.mjs" path --directory $ARTIFACT_DIR --platform windows --commit $env:CI_COMMIT_SHA --pipeline $env:CI_PIPELINE_ID --role msi | Select-Object -Last 1)
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $script:MSI_PATH)) { throw "MSI artifact lookup failed" }
    Assert-HeadlessContractArtifact

    Remove-ExistingRimeCutMsi
    $installerLog = Join-Path $RESULTS_DIR "msi-install.log"
    $installer = Start-Process -FilePath "msiexec.exe" -ArgumentList "/i", "`"$script:MSI_PATH`"", "/qn", "/norestart", "INSTALLDIR=`"$INSTALL_DIR`"", "/L*v", "`"$installerLog`"" -Wait -PassThru -WindowStyle Hidden
    if ($installer.ExitCode -ne 0) { throw "MSI installer failed with exit code $($installer.ExitCode)" }

    $installRegistryPaths = @(
        "Registry::HKEY_LOCAL_MACHINE\Software\rimecut\RimeCut",
        "Registry::HKEY_LOCAL_MACHINE\Software\WOW6432Node\rimecut\RimeCut",
        "Registry::HKEY_CURRENT_USER\Software\rimecut\RimeCut"
    )
    $installedDirectories = @($installRegistryPaths | ForEach-Object {
        if (Test-Path $_) { (Get-ItemProperty $_ -Name InstallDir -ErrorAction SilentlyContinue).InstallDir }
    } | Where-Object { $_ } | Sort-Object -Unique)
    if ($installedDirectories.Count -ne 1) { throw "expected exactly one MSI InstallDir, found $($installedDirectories.Count)" }
    $INSTALL_DIR = $installedDirectories[0]

    $executables = @(Get-ChildItem -Path $INSTALL_DIR -Filter "RimeCut.exe" -File -Recurse)
    if ($executables.Count -ne 1) { throw "expected exactly one installed RimeCut.exe, found $($executables.Count)" }
    $APP_EXE = $executables[0].FullName
    if (Test-NetConnection -ComputerName 127.0.0.1 -Port $PORT -InformationLevel Quiet -WarningAction SilentlyContinue) {
        throw "port $PORT is already occupied before application startup"
    }

    Remove-Item Env:RIMECUT_E2E_WEBDRIVER -ErrorAction SilentlyContinue
    $env:RIMECUT_E2E_ISOLATION = "1"
    $env:RIMECUT_DATA_DIR = Join-Path $TEST_ROOT "default-data"
    $APP_PROCESS = Start-Process -FilePath $APP_EXE -PassThru -RedirectStandardOutput (Join-Path $RESULTS_DIR "default-startup.log") -RedirectStandardError (Join-Path $RESULTS_DIR "default-startup.stderr.log")
    Start-Sleep -Seconds 8
    if ($APP_PROCESS.HasExited) { throw "packaged application exited during default startup" }
    if (Test-NetConnection -ComputerName 127.0.0.1 -Port $PORT -InformationLevel Quiet -WarningAction SilentlyContinue) {
        throw "normal release startup unexpectedly exposed WebDriver port $PORT"
    }
    Stop-RimeCut

    $env:RIMECUT_E2E_WEBDRIVER = "1"
    $env:RIMECUT_E2E_ISOLATION = "1"
    $env:RIMECUT_DATA_DIR = Join-Path $TEST_ROOT "e2e-data"
    $fixtureDir = Join-Path $TEST_ROOT "fixtures"
    New-Item -ItemType Directory -Path $fixtureDir -Force | Out-Null
    if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) { throw "ffmpeg is required for Windows HEVC E2E fixtures" }
    $fixtureSpecs = @(
        @{ Name = "test-video.mp4"; Source = "testsrc2=s=320x240:d=1:r=30"; Tone = "1000" },
        @{ Name = "test-panoramic.mp4"; Source = "testsrc2=s=640x320:d=2:r=30"; Tone = "440" }
    )
    foreach ($fixture in $fixtureSpecs) {
        $output = Join-Path $fixtureDir $fixture.Name
        $ffmpeg = Start-Process -FilePath "ffmpeg" -ArgumentList "-f", "lavfi", "-i", $fixture.Source, "-f", "lavfi", "-i", "sine=frequency=$($fixture.Tone):sample_rate=48000", "-shortest", "-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-tag:v", "hvc1", "-c:a", "aac", "-b:a", "96k", "-y", $output -Wait -PassThru -NoNewWindow -RedirectStandardOutput (Join-Path $RESULTS_DIR "$($fixture.Name).ffmpeg.log") -RedirectStandardError (Join-Path $RESULTS_DIR "$($fixture.Name).ffmpeg.stderr.log")
        if ($ffmpeg.ExitCode -ne 0 -or -not (Test-Path $output)) { throw "ffmpeg failed to generate $($fixture.Name)" }
    }
    foreach ($name in @("issue46-normal-180s.mp4", "issue46-panorama-180s.mp4")) {
        Copy-Item -LiteralPath (Join-Path $UI_AUTOMATION_DIR "fixtures\$name") -Destination (Join-Path $fixtureDir $name)
    }
    $env:RIMECUT_E2E_FIXTURES = $fixtureDir
    $env:RIMECUT_E2E_RESULTS = $RESULTS_DIR
    $env:BASE_URL = "http://tauri.localhost"
    $APP_PROCESS = Start-Process -FilePath $APP_EXE -PassThru -RedirectStandardOutput (Join-Path $RESULTS_DIR "application.log") -RedirectStandardError (Join-Path $RESULTS_DIR "application.stderr.log")

    $ready = $false
    for ($elapsed = 0; $elapsed -lt $TIMEOUT; $elapsed++) {
        if ($APP_PROCESS.HasExited) { throw "packaged application exited before WebDriver was ready" }
        try {
            $status = Invoke-WebRequest -Uri "http://127.0.0.1:$PORT/status" -UseBasicParsing -TimeoutSec 2
            $status.Content | Set-Content (Join-Path $RESULTS_DIR "webdriver-status.json")
            $ready = $true
            break
        } catch {}
        Start-Sleep -Seconds 1
    }
    if (-not $ready) { throw "timed out waiting for WebDriver" }

    Push-Location (Join-Path $REPO_ROOT "tests\ui_automation")
    try {
        & bun install --frozen-lockfile
        if ($LASTEXITCODE -ne 0) { throw "E2E dependency installation failed" }
        Connect-HeadlessContract
        & $NODE_EXECUTABLE .\node_modules\@wdio\cli\bin\wdio.js run wdio.conf.ts
        if ($LASTEXITCODE -ne 0) { throw "WebdriverIO failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
    $exitCode = 0
} catch {
    $failure = $_
    try {
        Get-CimInstance Win32_Process -ErrorAction Stop |
            Where-Object { $_.Name -match '^(rimecut|msedgewebview2)\.exe$' } |
            Select-Object Name, ProcessId, ParentProcessId, SessionId, CreationDate, WorkingSetSize |
            ConvertTo-Json -Depth 3 | Set-Content (Join-Path $RESULTS_DIR "failure-processes.json")
    } catch {
        $_ | Out-String | Set-Content (Join-Path $RESULTS_DIR "failure-processes-error.txt")
    }
    foreach ($logName in @("Application", "System")) {
        try {
            Get-WinEvent -FilterHashtable @{ LogName = $logName; StartTime = $e2eStartedAt } -ErrorAction Stop |
                Where-Object { $_.Level -le 3 } |
                Select-Object TimeCreated, ProviderName, Id, LevelDisplayName, Message |
                ConvertTo-Json -Depth 3 | Set-Content (Join-Path $RESULTS_DIR "failure-$logName-events.json")
        } catch {
            $_ | Out-String | Set-Content (Join-Path $RESULTS_DIR "failure-$logName-events-error.txt")
        }
    }
    Write-Error $failure
} finally {
    Cleanup
}

exit $exitCode
