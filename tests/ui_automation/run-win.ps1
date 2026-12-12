# Windows E2E test runner (PowerShell)
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File tests/ui_automation/run-win.ps1
#   bun run test:e2e:win

$REPO_ROOT = Resolve-Path "$PSScriptRoot\..\.."
$PORT = 4445
$TIMEOUT = 600
$APP_PROCESS = $null
$PINNED_NODE_VERSION = "v24.18.1"
$PINNED_NODE_SHA256 = "ac51903c4c111815d52280b1fdcc8da067cbb37e2fe1a765097b85c3292c8582"

function Cleanup {
    if ($script:APP_PROCESS -and -not $script:APP_PROCESS.HasExited) {
        Write-Host "Stopping Tauri dev app (PID $($script:APP_PROCESS.Id))..."
        taskkill /F /T /PID $script:APP_PROCESS.Id 2>&1 | Out-Null
    }
    if ($env:RIMECUT_DATA_DIR -and (Test-Path $env:RIMECUT_DATA_DIR)) {
        Remove-Item -Recurse -Force $env:RIMECUT_DATA_DIR -ErrorAction SilentlyContinue
    }
    $pub = Join-Path $REPO_ROOT "apps\web\public\test-fixtures"
    if (Test-Path $pub) {
        Remove-Item -Recurse -Force $pub -ErrorAction SilentlyContinue
    }
}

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
    $cacheBase = if ($env:LOCALAPPDATA) {
        Join-Path $env:LOCALAPPDATA "rimecut-ci-tools"
    } else {
        Join-Path $env:TEMP "rimecut-ci-tools"
    }
    $nodeDir = Join-Path $cacheBase "$PINNED_NODE_VERSION-win-x64"
    $nodeExe = Join-Path $nodeDir "node.exe"

    if (Test-Path $nodeExe) {
        $cachedHash = Get-Sha256FileHash -Path $nodeExe
        if ($cachedHash -eq $PINNED_NODE_SHA256) {
            Write-Host "Using cached official Node.js $PINNED_NODE_VERSION."
            return $nodeExe
        }
        Write-Warning "Cached Node.js checksum mismatch; downloading a clean copy."
        Remove-Item -Force $nodeExe
    }

    New-Item -ItemType Directory -Path $nodeDir -Force | Out-Null
    $downloadPath = "${nodeExe}.download-$PID"
    $downloadUrl = "https://nodejs.org/dist/$PINNED_NODE_VERSION/win-x64/node.exe"
    try {
        Write-Host "Downloading official Node.js $PINNED_NODE_VERSION..."
        Invoke-WebRequest -Uri $downloadUrl -OutFile $downloadPath -UseBasicParsing -ErrorAction Stop
        $downloadHash = Get-Sha256FileHash -Path $downloadPath
        if ($downloadHash -ne $PINNED_NODE_SHA256) {
            throw "Node.js checksum mismatch: expected $PINNED_NODE_SHA256, got $downloadHash"
        }
        Move-Item -Force $downloadPath $nodeExe
    } finally {
        Remove-Item -Force $downloadPath -ErrorAction SilentlyContinue
    }

    return $nodeExe
}

# Temp directory for test data
$TEST_DATA_DIR = Join-Path $env:TEMP "rimecut-test-$([System.IO.Path]::GetRandomFileName())"
New-Item -ItemType Directory -Path $TEST_DATA_DIR -Force | Out-Null
$env:RIMECUT_DATA_DIR = $TEST_DATA_DIR
if ($env:RIMECUT_EXTERNAL_FIXTURE_ROOT) {
    $env:RIMECUT_E2E_FIXTURES = $env:RIMECUT_EXTERNAL_FIXTURE_ROOT
    $externalFixture = Join-Path $env:RIMECUT_E2E_FIXTURES "hero8.mp4"
    if (-not (Test-Path -LiteralPath $externalFixture)) {
        Cleanup
        Write-Error "missing external fixture: $externalFixture"
        exit 1
    }
    $publicFixtures = Join-Path $REPO_ROOT "apps\web\public\test-fixtures"
    New-Item -ItemType Directory -Path $publicFixtures -Force | Out-Null
    Copy-Item -LiteralPath $externalFixture -Destination (Join-Path $publicFixtures "hero8.mp4") -Force
} else {
    $env:RIMECUT_E2E_FIXTURES = Join-Path $REPO_ROOT "tests\ui_automation\fixtures"

    # Generate HEVC test fixtures — DXVA decoder only supports HEVC.
    # ffmpeg writes progress to stderr; redirect all output to suppress PS errors.
    $FIXTURES_DIR = Join-Path $REPO_ROOT "tests\ui_automation\fixtures"
    New-Item -ItemType Directory -Path $FIXTURES_DIR -Force | Out-Null
    Write-Host "Generating HEVC test fixtures with ffmpeg..."
    cmd /c "ffmpeg -f lavfi -i `"testsrc2=s=320x240:d=1:r=30`" -f lavfi -i `"sine=frequency=1000:sample_rate=48000`" -shortest -c:v libx265 -preset ultrafast -pix_fmt yuv420p -tag:v hvc1 -c:a aac -b:a 96k -y `"$FIXTURES_DIR\test-video.mp4`" 2>&1 >NUL"
    if ($LASTEXITCODE -ne 0) { Write-Host "WARNING: ffmpeg failed for test-video.mp4 (exit $LASTEXITCODE)" }
    cmd /c "ffmpeg -f lavfi -i `"testsrc2=s=640x320:d=2:r=30`" -f lavfi -i `"sine=frequency=440:sample_rate=48000`" -shortest -c:v libx265 -preset ultrafast -pix_fmt yuv420p -tag:v hvc1 -c:a aac -b:a 96k -y `"$FIXTURES_DIR\test-panoramic.mp4`" 2>&1 >NUL"
    if ($LASTEXITCODE -ne 0) { Write-Host "WARNING: ffmpeg failed for test-panoramic.mp4 (exit $LASTEXITCODE)" }

    # Copy fixtures to Vite's public dir so tests can fetch them via HTTP
    $publicFixtures = Join-Path $REPO_ROOT "apps\web\public\test-fixtures"
    New-Item -ItemType Directory -Path $publicFixtures -Force | Out-Null
    Copy-Item "$FIXTURES_DIR\*.mp4" $publicFixtures
}

# Ensure bun's bunx.exe is used instead of Node.js v25's bunx wrapper
$env:PATH = "C:\Users\ci\.bun\bin;$env:PATH"
$env:CI = "false"

try {
    $NODE_EXECUTABLE = Get-VerifiedNodeRuntime
} catch {
    Cleanup
    Write-Error "Unable to prepare the official Node.js runtime: $_"
    exit 1
}
$NODE_RUNTIME_VERSION = & $NODE_EXECUTABLE --version
if ($LASTEXITCODE -ne 0) {
    Cleanup
    Write-Error "The verified Node.js runtime could not be executed"
    exit 1
}
Write-Host "WebdriverIO will run with Node.js $NODE_RUNTIME_VERSION."

# Start Tauri dev app in background
Write-Host "Starting Tauri dev app..."
Write-Host "Test data dir: $TEST_DATA_DIR"
Push-Location $REPO_ROOT
$env:PATH = "C:\Users\ci\.bun\bin;$env:PATH"
$APP_PROCESS = Start-Process -FilePath "bun" -ArgumentList "run","dev:tauri" `
    -PassThru -NoNewWindow
Pop-Location

# Wait for WebDriver server
Write-Host "Waiting for WebDriver server on port $PORT (timeout ${TIMEOUT}s)..."
$elapsed = 0
while ($true) {
    try {
        $null = Invoke-WebRequest -Uri "http://127.0.0.1:$PORT/status" `
            -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
        break
    } catch {}

    if ($APP_PROCESS.HasExited) {
        Cleanup
        Write-Error "App process exited unexpectedly"
        exit 1
    }
    if ($elapsed -ge $TIMEOUT) {
        Cleanup
        Write-Error "Timeout waiting for port $PORT"
        exit 1
    }
    Start-Sleep -Seconds 1
    $elapsed++
}
Write-Host "WebDriver server ready."

# Run tests
Write-Host "Running tests..."
Push-Location (Join-Path $REPO_ROOT "tests\ui_automation")
& bun install --frozen-lockfile 2>&1
if ($LASTEXITCODE -ne 0) {
    $INSTALL_EXIT = $LASTEXITCODE
    Cleanup
    Write-Error "E2E dependency installation failed"
    exit $INSTALL_EXIT
}

$TEST_EXIT = 0
& $NODE_EXECUTABLE .\node_modules\@wdio\cli\bin\wdio.js run wdio.conf.ts
if ($LASTEXITCODE -ne 0) { $TEST_EXIT = $LASTEXITCODE }
Pop-Location

Cleanup
exit $TEST_EXIT
