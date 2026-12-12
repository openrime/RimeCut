$ErrorActionPreference = "Stop"

$REPO_ROOT = (Resolve-Path "$PSScriptRoot\..").Path
$ANDROID_PROJECT = Join-Path $REPO_ROOT "apps\tauri\src-tauri\gen\android"
. "$PSScriptRoot\ci-android-env-win.ps1"

function Assert-CommandSucceeded {
    param(
        [Parameter(Mandatory = $true)][string]$Message,
        [Parameter(Mandatory = $true)][int]$ExitCode
    )
    if ($ExitCode -ne 0) { throw "$Message (exit $ExitCode)" }
}

Push-Location $REPO_ROOT
try {
    & bun install --frozen-lockfile
    Assert-CommandSucceeded "bun install failed" $LASTEXITCODE

    & rustup target add x86_64-linux-android
    Assert-CommandSucceeded "unable to install the Android Rust target" $LASTEXITCODE

    & bun run --cwd apps/tauri stage:plugins:core
    Assert-CommandSucceeded "unable to stage core plugins" $LASTEXITCODE

    Push-Location apps/tauri
    try {
        $env:npm_execpath = "bun"
        & bun node_modules/@tauri-apps/cli/tauri.js android init --ci
        Assert-CommandSucceeded "tauri android init failed" $LASTEXITCODE
        $APP_BUILD_GRADLE = (Resolve-Path -LiteralPath "src-tauri/gen/android/app/build.gradle.kts").Path
        $APP_BUILD_GRADLE_CONTENT = [IO.File]::ReadAllText($APP_BUILD_GRADLE)
        $APP_BUILD_GRADLE_CONTENT = [Text.RegularExpressions.Regex]::Replace(
            $APP_BUILD_GRADLE_CONTENT,
            "(?m)^(\s*)minSdk = \d+",
            '${1}minSdk = 28'
        )
        [IO.File]::WriteAllText($APP_BUILD_GRADLE, $APP_BUILD_GRADLE_CONTENT)

        $GRADLE_PROPERTIES = (Resolve-Path -LiteralPath "src-tauri/gen/android/gradle.properties").Path
        [IO.File]::AppendAllText(
            $GRADLE_PROPERTIES,
            [Environment]::NewLine + "kotlin.compiler.execution.strategy=in-process" + [Environment]::NewLine
        )

        & bun node_modules/@tauri-apps/cli/tauri.js android build --debug --target x86_64
        Assert-CommandSucceeded "tauri android build failed" $LASTEXITCODE
    } finally {
        Pop-Location
    }

    $APP_VERSION_OUTPUT = & bun -e "console.log(require('./apps/tauri/src-tauri/tauri.conf.json').version)"
    Assert-CommandSucceeded "unable to read the application version" $LASTEXITCODE
    $APP_VERSION = ($APP_VERSION_OUTPUT | Select-Object -Last 1).Trim()

    & bun scripts/ci-artifacts.mjs stage `
        --platform android `
        --source apps/tauri/src-tauri/gen/android/app/build/outputs/apk/universal/debug `
        --output ci-delivery/android `
        --commit $env:CI_COMMIT_SHA `
        --pipeline $env:CI_PIPELINE_ID `
        --version $APP_VERSION
    Assert-CommandSucceeded "unable to stage Android artifacts" $LASTEXITCODE

    & bun scripts/ci-artifacts.mjs verify `
        --directory ci-delivery/android `
        --platform android `
        --commit $env:CI_COMMIT_SHA `
        --pipeline $env:CI_PIPELINE_ID
    Assert-CommandSucceeded "Android artifact verification failed" $LASTEXITCODE
} finally {
    if (Test-Path (Join-Path $ANDROID_PROJECT "gradlew.bat")) {
        Push-Location $ANDROID_PROJECT
        try {
            $savedPreference = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            & .\gradlew.bat --stop
            if ($LASTEXITCODE -ne 0) {
                Write-Warning "Gradle daemon stop returned $LASTEXITCODE"
            }
            $ErrorActionPreference = $savedPreference
        } finally {
            Pop-Location
        }
    }
    Pop-Location
}
