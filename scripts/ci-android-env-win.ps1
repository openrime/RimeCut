$ErrorActionPreference = "Stop"

if (-not $env:LOCALAPPDATA) { throw "LOCALAPPDATA is required" }

$env:BUN_INSTALL_CACHE_DIR = if ($env:BUN_INSTALL_CACHE_DIR) { $env:BUN_INSTALL_CACHE_DIR } else { Join-Path $env:LOCALAPPDATA "rimecut-bun-cache" }
$env:RIMECUT_MODEL_CACHE = if ($env:RIMECUT_MODEL_CACHE) { $env:RIMECUT_MODEL_CACHE } else { Join-Path $env:LOCALAPPDATA "rimecut-model-cache" }
$env:RIMECUT_CI_TOOL_CACHE = if ($env:RIMECUT_CI_TOOL_CACHE) { $env:RIMECUT_CI_TOOL_CACHE } else { Join-Path $env:LOCALAPPDATA "rimecut-ci-tools" }
$env:JAVA_HOME = if ($env:JAVA_HOME) { $env:JAVA_HOME } else { "C:\Program Files\Microsoft\jdk-17.0.20.8-hotspot" }
$env:ANDROID_HOME = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { "C:\Program Files (x86)\Android\android-sdk" }
$env:ANDROID_SDK_ROOT = if ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { $env:ANDROID_HOME }
$env:TAURI_ENV_PLATFORM = "android"
$env:RIMECUT_NATIVE_DECODE = "0"
Remove-Item Env:npm_execpath -ErrorAction SilentlyContinue
$env:Path = "$env:JAVA_HOME\bin;$env:ANDROID_SDK_ROOT\platform-tools;$env:ANDROID_SDK_ROOT\emulator;$env:ANDROID_SDK_ROOT\cmdline-tools\latest\bin;$env:Path"
