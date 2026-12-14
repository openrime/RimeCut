#requires -Version 5.1
<#
.SYNOPSIS
  Run the real-media Direct -> Feature Points -> Direct actual-frame capture against a
  running (or newly launched) RimeCut host.

.DESCRIPTION
  Drives tests/ui_automation/specs/adaptive-real-media-ab.test.ts against a real
  dual-fisheye .insv fixture. The spec imports the fixture itself through the
  native-path E2E transport, pins the UI locale to `en`, applies the stitch-mode
  sequence, and writes per-frame PNGs, full-window screenshots, pixel statistics
  and Adaptive solver evidence.

  With -NoLaunch the script assumes a host is already serving WebDriver on
  -Port. Without it, the script starts the Premium host WITHOUT rebuilding:

    node scripts/run-host.mjs dev:tauri --features e2e-webdriver --no-watch

  `--no-watch` is required: while the Rust workspace is being edited, Tauri's
  file watcher rebuilds and restarts the app, which kills the WebDriver session
  mid-capture.

  Native plugin artifacts must already be built and staged (see
  `node scripts/stage-plugins.mjs --profile windows-native --runtime-profile release`
  in the Premium checkout). This script never runs `build:native` or the Tauri
  Rust build on its own.

.PARAMETER Backend
  native -> RIMECUT_CODEC=native (MF/DXVA decode + D3D12 compositor)
  web    -> RIMECUT_CODEC=web    (WebCodecs decode + WASM/WebGPU compositor)

.PARAMETER Launch
  Start the Premium host as a child process for the duration of the run.
  Omit when another process already owns the WebDriver port.

.EXAMPLE
  ./run-actual-media-ab.ps1 -Backend native -Launch

.EXAMPLE
  ./run-actual-media-ab.ps1 -Backend web -Launch -Label adaptive-web-wasm
#>
[CmdletBinding()]
param(
	[ValidateSet("native", "web")]
	[string]$Backend = "native",

	[string]$Fixture = $env:SEAM_FIXTURE,
	[string]$PremiumRoot,
	[string]$OutputRoot = (Join-Path (Join-Path $PSScriptRoot "..\..\.thinkrail\context\_work") "actual-media\issue86"),
	[string]$Label,
	[int]$Port = 4445,
	[int]$DevPort = 5173,
	[int]$FrameCount = 10,
	[string]$Modes = "direct,nn-features,direct",
	[int[]]$Indices = @(),
	[string]$DurationSeconds,
	[string]$Fps,
	[string]$Spec = "./specs/adaptive-real-media-ab.test.ts",
	[string]$Stage = ".stage/issue29-shared-host-native",
	[switch]$Launch,
	[switch]$KeepHost,
	[int]$HostStartTimeoutSeconds = 1800
)

$ErrorActionPreference = "Stop"
$PublicRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$testsDirectory = $PSScriptRoot

function Test-TcpPort([int]$targetPort) {
	$client = [System.Net.Sockets.TcpClient]::new()
	try {
		$client.Connect("127.0.0.1", $targetPort)
		return $true
	} catch {
		return $false
	} finally {
		$client.Dispose()
	}
}

if (-not $Label) {
	$Label = if ($Backend -eq "native") { "adaptive-native" } else { "adaptive-web-wasm" }
}

if (-not $Fixture) {
	throw "Specify -Fixture or SEAM_FIXTURE with the real-media path."
}

if (-not (Test-Path -LiteralPath $Fixture)) {
	throw "Real-media fixture not found: $Fixture"
}
$fixtureItem = Get-Item -LiteralPath $Fixture
$fixtureDirectory = $fixtureItem.DirectoryName
$fixtureName = $fixtureItem.Name

function Resolve-ProbeValue([string]$explicitValue, [string]$expression, [string]$what) {
	if ($explicitValue) { return $explicitValue }
	$probe = Get-Command ffprobe -ErrorAction SilentlyContinue
	if (-not $probe) {
		throw "ffprobe is not on PATH; pass -$what explicitly."
	}
	$value = (& $probe.Source -v error -select_streams v:0 -show_entries $expression -of csv=p=0 $Fixture) |
		Select-Object -First 1
	if (-not $value) { throw "ffprobe could not read $what from $Fixture" }
	return $value.Trim()
}

$duration = if ($DurationSeconds) {
	$DurationSeconds
} else {
	$probe = Get-Command ffprobe -ErrorAction SilentlyContinue
	if (-not $probe) { throw "ffprobe is not on PATH; pass -DurationSeconds explicitly." }
	((& $probe.Source -v error -show_entries format=duration -of csv=p=0 $Fixture) | Select-Object -First 1).Trim()
}
$durationValue = [double]::Parse($duration, [System.Globalization.CultureInfo]::InvariantCulture)
if ($durationValue -le 0) { throw "Invalid media duration: $duration" }

$fps = if ($Fps) {
	$Fps
} else {
	$probe = Get-Command ffprobe -ErrorAction SilentlyContinue
	if (-not $probe) { throw "ffprobe is not on PATH; pass -Fps explicitly." }
	$rate = ((& $probe.Source -v error -select_streams v:0 -show_entries stream=r_frame_rate -of csv=p=0 $Fixture) |
		Select-Object -First 1).Trim()
	$parts = $rate.Split("/")
	if ($parts.Count -eq 2 -and [double]$parts[1] -gt 0) {
		([double]$parts[0] / [double]$parts[1]).ToString("0.###", [System.Globalization.CultureInfo]::InvariantCulture)
	} else {
		$rate
	}
}

$runDirectory = Join-Path (Join-Path $OutputRoot $Label) ""
$captureDirectory = Join-Path $runDirectory "captures"
$resultsDirectory = Join-Path $runDirectory "e2e"
$logsDirectory = Join-Path $runDirectory "host-logs"
New-Item -ItemType Directory -Force -Path $captureDirectory, $resultsDirectory, $logsDirectory | Out-Null

$codec = if ($Backend -eq "native") { "native" } else { "web" }

$env:RIMECUT_E2E_WEBDRIVER = "1"
$env:RIMECUT_SLOT = "0"
$env:RIMECUT_CODEC = $codec
$env:RIMECUT_PLUGIN_STAGE = $Stage
$env:RIMECUT_E2E_FIXTURES = $fixtureDirectory
$env:RIMECUT_DATA_DIR = Join-Path $env:TEMP "rimecut-issue29-$Backend"
$env:RIMECUT_E2E_PLATFORM = "windows"
$env:RIMECUT_E2E_PORT = "$Port"
$env:RIMECUT_E2E_SPECS = $Spec
$env:RIMECUT_E2E_RESULTS = $resultsDirectory
$env:RIMECUT_E2E_TIMEOUT_MS = "900000"
$env:RIMECUT_E2E_EDITOR_READY_TIMEOUT_MS = "240000"
$env:SEAM_FIXTURE = $fixtureItem.FullName
$env:SEAM_FIXTURE_ROOT = $fixtureDirectory
$env:SEAM_DURATION_SECONDS = $durationValue.ToString([System.Globalization.CultureInfo]::InvariantCulture)
$env:SEAM_FPS = $fps
$env:SEAM_LABEL = $Label
$env:SEAM_OUTPUT_DIR = $captureDirectory
$env:SEAM_FRAME_COUNT = "$FrameCount"
$env:SEAM_MODES = $Modes
$env:SEAM_LOCALE = "en"
# The host resolves the fixture through the native picker bridge at launch;
# the spec then clicks Import instead of synthesising a file-input change.
$env:VITE_RIMECUT_CAPTURE_MEDIA_PATH = $fixtureItem.FullName
$env:SEAM_IMPORT_MODE = "button"
if ($Indices.Count -gt 0) {
	$env:SEAM_INDICES = ($Indices -join ",")
} else {
	Remove-Item Env:SEAM_INDICES -ErrorAction SilentlyContinue
}
# The fixture is an explicit external input; never inherit a sibling checkout.
$env:RIMECUT_EXTERNAL_FIXTURE_ROOT = $fixtureDirectory

$hostCommand = "node scripts/run-host.mjs dev:tauri --features e2e-webdriver --no-watch"
$wdioCommand = "node .\node_modules\@wdio\cli\bin\wdio.js run wdio.conf.ts"

@(
	"fixture=$($fixtureItem.FullName)",
	"duration=$duration",
	"fps=$fps",
	"backend=$Backend codec=$codec",
	"port=$Port",
	"modes=$Modes frameCount=$FrameCount indices=$($env:SEAM_INDICES)",
	"captures=$captureDirectory",
	"results=$resultsDirectory",
	"stage=$Stage",
	"host: RIMECUT_PLUGIN_STAGE=$Stage $hostCommand (cwd=$PremiumRoot)",
	"wdio: $wdioCommand (cwd=$testsDirectory)"
) | Set-Content -Encoding utf8 (Join-Path $runDirectory "run-command.txt")

$hostProcess = $null
try {
	if ($Launch) {
		if (-not $PremiumRoot) {
			throw "-PremiumRoot is required with -Launch; this script never assumes a sibling checkout."
		}
		$PremiumRoot = (Resolve-Path -LiteralPath $PremiumRoot).Path
		if (-not (Test-Path -LiteralPath (Join-Path $PremiumRoot "scripts\run-host.mjs"))) {
			throw "Premium checkout not found at $PremiumRoot"
		}
		Write-Host "[actual-media] staging check: $PremiumRoot/$Stage"
		$stagedAdaptive = Join-Path $PremiumRoot (Join-Path $Stage "org.rimecut.rimeflow-panorama-adaptive\dist\index.js")
		if (-not (Test-Path -LiteralPath $stagedAdaptive)) {
			throw "Adaptive plugin is not staged at $stagedAdaptive. Run: `$env:RIMECUT_PLUGIN_STAGE='$Stage'; node scripts/stage-plugins.mjs --profile windows-native --runtime-profile release (cwd=$PremiumRoot)"
		}
		if (Test-TcpPort $Port) {
			throw "WebDriver port $Port is already in use. Stop the stale host (or use -NoLaunch to test against it)."
		}
		if (Test-TcpPort $DevPort) {
			throw "Vite dev port $DevPort is already in use (stale host/Vite). Free it before launching; this script never kills other processes."
		}
		Write-Host "[actual-media] starting host: $hostCommand"
		$hostProcess = Start-Process -FilePath "node" `
			-ArgumentList @("scripts/run-host.mjs", "dev:tauri", "--features", "e2e-webdriver", "--no-watch") `
			-WorkingDirectory $PremiumRoot `
			-PassThru -NoNewWindow `
			-RedirectStandardOutput (Join-Path $logsDirectory "host-out.log") `
			-RedirectStandardError (Join-Path $logsDirectory "host-err.log")

		$deadline = (Get-Date).AddSeconds($HostStartTimeoutSeconds)
		$ready = $false
		while ((Get-Date) -lt $deadline) {
			if ($hostProcess.HasExited) {
				throw "host exited early with code $($hostProcess.ExitCode); see $logsDirectory"
			}
			# Require both listeners: a stale app can briefly answer on the
			# WebDriver port while Vite is still booting.
			if ((Test-TcpPort $DevPort) -and (Test-TcpPort $Port)) {
				$ready = $true
				break
			}
			Start-Sleep -Seconds 2
		}
		if (-not $ready) {
			throw "Dev port $DevPort and/or WebDriver port $Port did not open within $HostStartTimeoutSeconds s; see $logsDirectory"
		}
		Write-Host "[actual-media] listening: Vite 127.0.0.1:$DevPort, WebDriver 127.0.0.1:$Port"
	} else {
		if (-not (Test-TcpPort $Port)) {
			throw "No WebDriver listener on 127.0.0.1:$Port. Start the host first (see run-command.txt) or pass -Launch."
		}
	}

	Push-Location $testsDirectory
	try {
		& node .\node_modules\@wdio\cli\bin\wdio.js run wdio.conf.ts
		$wdioExit = $LASTEXITCODE
	} finally {
		Pop-Location
	}

	Write-Host "[actual-media] captures:   $captureDirectory"
	Write-Host "[actual-media] summary:    $(Join-Path $captureDirectory "$Label-capture-summary.json")"
	Write-Host "[actual-media] junit:      $(Join-Path $resultsDirectory 'junit')"
	if ($wdioExit -ne 0) { throw "wdio exited with code $wdioExit" }
} finally {
	if ($KeepHost) {
		if ($hostProcess -and -not $hostProcess.HasExited) {
			Write-Host "[actual-media] keeping host process tree $($hostProcess.Id) alive"
		}
	} elseif ($hostProcess -and -not $hostProcess.HasExited) {
		Write-Host "[actual-media] stopping host process tree $($hostProcess.Id)"
		& taskkill /PID $hostProcess.Id /T /F | Out-Null
	}
}
