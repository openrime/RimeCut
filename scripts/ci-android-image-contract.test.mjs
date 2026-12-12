import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const dockerfile = readFileSync("ci/images/android/Dockerfile", "utf8");
const buildScript = readFileSync("ci/images/build-android.sh", "utf8");
const packageScript = readFileSync("scripts/ci-android-build-linux.sh", "utf8");

test("Android toolchain recipe contains the configured app build-tools version", () => {
	assert.match(dockerfile, /ARG ANDROID_APP_BUILD_TOOLS=35\.0\.0/);
	assert.match(dockerfile, /"build-tools;\$\{ANDROID_APP_BUILD_TOOLS\}"/);
	assert.match(
		dockerfile,
		/test -d "\$\{ANDROID_SDK_ROOT\}\/build-tools\/\$\{ANDROID_APP_BUILD_TOOLS\}"/,
	);
	assert.match(
		packageScript,
		/\[\[ -d "\$\{ANDROID_SDK_ROOT\}\/build-tools\/35\.0\.0" \]\]/,
	);
});

test("Android image build script validates the published immutable manifest digest", () => {
	assert.match(buildScript, /RIMECUT_ANDROID_IMAGE_TAG:-2026\.08\.2/);
	assert.match(dockerfile, /org\.opencontainers\.image\.version="2026\.08\.2"/);
	assert.match(buildScript, /Registry manifest digest:/);
	assert.match(buildScript, /Docker-Content-Digest:/);
});

test("Android package setup configures the generated app minSdk", () => {
	assert.match(packageScript, /minSdk = 28/);
});
