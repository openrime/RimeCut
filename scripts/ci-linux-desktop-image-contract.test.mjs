import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const dockerfile = readFileSync("ci/images/linux-desktop/Dockerfile", "utf8");
const doctor = readFileSync("ci/images/linux-desktop/doctor.sh", "utf8");
const identity = readFileSync(
	"ci/images/linux-desktop/image-contract.env",
	"utf8",
);
const buildScript = readFileSync("ci/images/build-linux-desktop.sh", "utf8");
const verifier = readFileSync(
	"ci/images/verify-linux-desktop-image.sh",
	"utf8",
);
const uiPackage = readFileSync("tests/ui_automation/package.json");
const uiLockfile = readFileSync("tests/ui_automation/bun.lock");

const baseDigest =
	"sha256:7c61c0d3b0042dcd01e0f14b9a619f8765c082299618817b9d3f1d374c7e67cc";
const imageVersion = "2026.08.15.1";
const bunCache = "/cache/rimecut/linux-amd64/ci-base-2026.08.5/bun";
const uiPackageSha256 =
	"dee0d804c81a20a2f7b508f8fce13eb4b3d1959b374d5d30f5bc24aae84e5dac";
const uiLockfileSha256 =
	"62dd0d4c92ef23677d9f7db7f2681f6c2dab7a6516388b1468f332971bf47bce";
const candidateConfigHex =
	"82a8954e0e9df62e6e019372ec2bdd73347ad281f50e1a96d9042c7d79c83145";
const runtimeProviders = [
	["xdpyinfo", "x11-utils", "7.7+6build2", "X11_UTILS"],
	["xwd", "x11-apps", "7.7+11build3", "X11_APPS"],
	["ss", "iproute2", "6.1.0-1ubuntu6.4", "IPROUTE2"],
	["ffprobe", "ffmpeg", "7:6.1.1-3ubuntu5", "FFMPEG"],
	["xauth", "xauth", "1:1.1.2-1build1", "XAUTH_PACKAGE"],
];
const runtimeTools = [
	["xdpyinfo", "XDPYINFO", "1.3.4"],
	["xwd", "XWD", "1.0.9"],
	["ss", "SS", "6.1.0"],
	["ffprobe", "FFPROBE", "6.1.1-3ubuntu5"],
	["xauth", "XAUTH", "1.1.2"],
];

test("Linux desktop image derives from the immutable portable toolchain", () => {
	assert.match(dockerfile, new RegExp(`^FROM .*ci-base@${baseDigest}$`, "m"));
	assert.match(identity, new RegExp(`ci-base@${baseDigest}$`, "m"));
	assert.match(
		dockerfile,
		new RegExp(
			`org\\.opencontainers\\.image\\.version="${imageVersion.replaceAll(".", "\\.")}"`,
		),
	);
	assert.ok(identity.includes(`IMAGE_VERSION=${imageVersion}`));
	assert.ok(doctor.includes(`"${imageVersion}"`));
	assert.ok(verifier.includes(`"${imageVersion}"`));
	assert.ok(buildScript.includes(`IMAGE_TAG:-${imageVersion}`));
	assert.doesNotMatch(dockerfile, /ci-android|android-sdk|\/dev\/kvm/i);
});

test("Tauri AppImage bundler closure is immutable and offline", () => {
	assert.match(
		dockerfile,
		/TAURI_LINUXDEPLOY_DOWNLOAD_SHA256=e762bea85c8eb0d4b3508d46e5c1f037f717d0f9303ae3b4aafc8b04991fa1ef/,
	);
	assert.match(
		dockerfile,
		/printf '\\0\\0\\0' \| dd of=.*linuxdeploy-x86_64\.AppImage.*seek=8 count=3 conv=notrunc/,
	);
	const assets = [
		[
			"AppRun-x86_64",
			"f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f",
		],
		[
			"linuxdeploy-x86_64.AppImage",
			"20eebde3c18ae2e44279bd624fc72482503aece216d5d77f10932235342f71c1",
		],
		[
			"linuxdeploy-plugin-appimage.AppImage",
			"a45d3e227bc7f397e9cf6bfa4c9507494efa2293357b6e86690a3de2ca992e79",
		],
		[
			"linuxdeploy-plugin-gtk.sh",
			"cb379f9b0733e9ad9f8bd78f8c2fa038aef2478523bb7d4c8e64ff6a1ea3501a",
		],
		[
			"linuxdeploy-plugin-gstreamer.sh",
			"c107b49d84edbffc6ab226ed1007e0626a4f7aa2c3a36b7782bef62351d49e94",
		],
		[
			"runtime-x86_64",
			"1cc49bcf1e2ccd593c379adb17c9f85a36d619088296504de95b1d06215aebbf",
		],
	];
	assert.match(dockerfile, /XDG_CACHE_HOME=\/opt\/rimecut\/tauri-cache/);
	assert.match(
		dockerfile,
		/LDAI_RUNTIME_FILE=\/opt\/rimecut\/tauri-cache\/tauri\/runtime-x86_64/,
	);
	assert.match(dockerfile, /sha256sum --check --strict/);
	assert.match(
		dockerfile,
		/curl --fail --location --http1\.1 --retry 3 --retry-all-errors/,
		"pinned asset downloads must retry transport failures without HTTP/2",
	);
	for (const [name, hash] of assets) {
		assert.ok(dockerfile.includes(name), `Dockerfile must install ${name}`);
		assert.ok(dockerfile.includes(hash), `Dockerfile must pin ${name}`);
		assert.ok(identity.includes(hash), `contract must pin ${name}`);
		assert.ok(doctor.includes(name), `doctor must verify ${name}`);
		assert.ok(verifier.includes(name), `verifier must verify ${name}`);
	}
	assert.match(identity, /RIMECUT_TAURI_CLI_VERSION=2\.10\.1/);
	assert.match(identity, /RIMECUT_TAURI_APPIMAGE_RUNTIME_SIZE=944632/);
});

test("reviewed WebDriverIO lock seeds a fail-closed offline Bun cache", () => {
	assert.equal(
		createHash("sha256").update(uiPackage).digest("hex"),
		uiPackageSha256,
	);
	assert.equal(
		createHash("sha256").update(uiLockfile).digest("hex"),
		uiLockfileSha256,
	);
	for (const [name, hash] of [
		["WDIO_PACKAGE", uiPackageSha256],
		["WDIO_LOCKFILE", uiLockfileSha256],
	]) {
		assert.ok(
			identity.includes(`RIMECUT_LINUX_DESKTOP_${name}_SHA256=${hash}`),
		);
		assert.ok(buildScript.includes(`RIMECUT_LINUX_DESKTOP_${name}_SHA256`));
		assert.ok(dockerfile.includes(hash));
		assert.ok(doctor.includes(`RIMECUT_LINUX_DESKTOP_${name}_SHA256`));
		assert.ok(verifier.includes(`RIMECUT_LINUX_DESKTOP_${name}_SHA256`));
	}
	assert.ok(identity.includes(`RIMECUT_LINUX_DESKTOP_BUN_CACHE=${bunCache}`));
	assert.ok(dockerfile.includes(`BUN_CACHE_PATH=${bunCache}`));
	assert.match(buildScript, /tests\/ui_automation\/package\.json/);
	assert.match(buildScript, /tests\/ui_automation\/bun\.lock/);
	assert.match(buildScript, /build_context="\$\(mktemp -d\)"/);
	assert.match(dockerfile, /bun install --frozen-lockfile/);
	assert.match(doctor, /bun install --frozen-lockfile/);
	assert.match(verifier, /bun install --frozen-lockfile/);
	assert.match(doctor, /wdio\.offline-install=pass/);
	assert.match(verifier, /wdio\.offline-install=pass/);
	assert.doesNotMatch(dockerfile, /COPY[^\n]*node_modules/);
	assert.doesNotMatch(buildScript, /node_modules/);
});

test("exact-digest verifier checks versions and private runtime lifecycle", () => {
	assert.match(verifier, /ci-linux-desktop@sha256:/);
	assert.match(
		verifier,
		/podman run --rm --interactive --network none --pull=never --cap-drop=all/,
	);
	assert.match(
		verifier,
		/source "\$\{CONTRACT\}"[\s\S]*RIMECUT_TAURI_BUNDLER_CACHE/,
	);
	assert.match(verifier, /tool\.bun/);
	assert.match(verifier, /xvfb\.readiness=pass/);
	assert.match(verifier, /xvfb\.cleanup=pass/);
	assert.match(verifier, /dbus\.session=pass/);
	assert.match(verifier, /xauth\.private-authority=pass/);
	assert.match(verifier, /xdpyinfo\.private-display=pass/);
	assert.match(verifier, /xwd\.root-capture=pass/);
	assert.match(verifier, /ss\.capability=pass/);
	assert.match(
		verifier,
		/ffprobe_formats="\$\(ffprobe -v error -formats 2>&1\)"/,
	);
	assert.match(verifier, /ffprobe\.mp4=present/);
	assert.doesNotMatch(verifier, /ffprobe[^\n]*\|[^\n]*grep[^\n]*q/);
	assert.doesNotMatch(
		verifier,
		/--privileged|--device(?:=|\s)|--volume(?:=|\s)|--mount(?:=|\s)|\/dev\/dri|\/dev\/kvm|docker\.sock/,
	);
});

test("desktop dependencies are direct-version pinned", () => {
	assert.equal(
		dockerfile.match(/apt-get -o Acquire::ForceIPv4=true/g)?.length,
		2,
		"apt index and package downloads must use the proven IPv4 build path",
	);
	for (const packageName of [
		"libgtk-3-dev",
		"libwebkit2gtk-4.1-dev",
		"libjavascriptcoregtk-4.1-dev",
		"libsoup-3.0-dev",
		"libgstreamer1.0-dev",
		"gstreamer1.0-plugins-good",
		"gstreamer1.0-plugins-bad",
		"gstreamer1.0-plugins-ugly",
		"gstreamer1.0-libav",
		"xvfb",
		"dbus-x11",
		"webkit2gtk-driver",
		"patchelf",
		"squashfs-tools",
		...runtimeProviders.map(([, packageName]) => packageName),
	]) {
		assert.match(
			dockerfile,
			new RegExp(`${packageName.replaceAll(".", "\\.")}=\\S+`),
		);
	}
	for (const [
		commandName,
		packageName,
		version,
		identityName,
	] of runtimeProviders) {
		assert.ok(
			dockerfile.includes(`${packageName}=${version}`),
			`Dockerfile must pin ${commandName} provider ${packageName}`,
		);
		assert.ok(
			identity.includes(
				`RIMECUT_LINUX_DESKTOP_${identityName}_VERSION=${version}`,
			),
			`contract must identify ${commandName} provider version`,
		);
		assert.ok(
			doctor.includes(`expect_package ${packageName}`),
			`doctor must verify ${commandName} provider`,
		);
		assert.ok(
			verifier.includes(`${packageName}=${version}`),
			`verifier must pin ${commandName} provider`,
		);
	}
});

test("offline doctor covers build, bundle, display, media, and WebDriver contracts", () => {
	for (const expected of [
		"webkit2gtk-4.1",
		"javascriptcoregtk-4.1",
		"libsoup-3.0",
		"gstreamer-app-1.0",
		"WebKitWebDriver",
		"Xvfb",
		"dbus-run-session",
		"unsquashfs",
		"patchelf",
		"avdec_h264",
		...runtimeProviders.map(([commandName]) => commandName),
	]) {
		assert.ok(doctor.includes(expected), `doctor must check ${expected}`);
	}
	for (const commandName of runtimeProviders.map(([name]) => name)) {
		assert.match(doctor, new RegExp(`tool\\.${commandName}`));
		assert.ok(
			verifier.includes(`tool.${commandName}`),
			`verifier must record ${commandName} version`,
		);
	}
	for (const [commandName, identityName, version] of runtimeTools) {
		assert.ok(
			identity.includes(
				`RIMECUT_LINUX_DESKTOP_${identityName}_VERSION=${version}`,
			),
			`contract must pin ${commandName} tool identity`,
		);
	}
	assert.match(buildScript, /podman run --rm --network none --pull=never/);
});

test("publisher refuses mutable tags and validates by Registry digest", () => {
	assert.match(buildScript, /\[\[ "\$\{TAG\}" != "latest" \]\]/);
	assert.match(buildScript, /refusing to overwrite/);
	assert.match(
		buildScript,
		/tag must match the repository image contract version/,
	);
	assert.match(buildScript, /Docker-Content-Digest:/);
	assert.match(buildScript, /digest_ref="\$\{IMAGE\}@\$\{registry_digest\}"/);
	assert.match(
		buildScript,
		/podman pull --tls-verify=false "\$\{digest_ref\}"/,
	);
	assert.match(buildScript, /--cap-drop=all/);
	assert.match(buildScript, /--security-opt=no-new-privileges/);
	assert.match(verifier, /--cap-drop=all/);
	assert.match(verifier, /--security-opt=no-new-privileges/);
	assert.doesNotMatch(
		buildScript,
		/--privileged|--device(?:=|\s)|--volume(?:=|\s)|--mount(?:=|\s)|\/dev\/dri|\/dev\/kvm|docker\.sock/,
	);
});

test("build and publish are explicit fail-closed phases", () => {
	const buildPhase = buildScript.match(
		/^build_candidate\(\) \{([\s\S]*?)^\}/m,
	)?.[1];
	const publishPhase = buildScript.match(
		/^publish_candidate\(\) \{([\s\S]*?)^\}/m,
	)?.[1];
	assert.ok(buildPhase, "build phase must be independently inspectable");
	assert.ok(publishPhase, "publish phase must be independently inspectable");
	assert.doesNotMatch(buildPhase, /podman push|curl[^\n]*(?:--request|-X)/);
	assert.match(
		buildPhase,
		/Build-only phase complete; no Registry content was published/,
	);
	assert.match(buildScript, /readonly PHASE="\$\{1:-build\}"/);
	assert.match(buildScript, /build\)\s+[\s\S]*?build_candidate\s+;;/);
	assert.match(
		buildScript,
		/publish\)\s+[\s\S]*?\[\[ "\$#" -eq 2 \]\][\s\S]*?publish_candidate "\$2"/,
	);
	assert.match(
		publishPhase,
		/publish requires an explicit tested local candidate image ID/,
	);
	assert.match(
		publishPhase,
		/podman push --tls-verify=false "\$\{tested_image_id\}" "docker:\/\/\$\{FULL_IMAGE\}"/,
	);
	assert.match(
		publishPhase,
		/published config digest differs from the tested candidate/,
	);
	assert.match(
		publishPhase,
		/published layers differ from the tested candidate/,
	);
});

test("local image IDs are canonicalized without weakening identity binding", () => {
	const canonicalizer = buildScript.match(
		/^canonical_image_id\(\) \{[\s\S]*?^\}/m,
	)?.[0];
	assert.ok(
		canonicalizer,
		"image ID canonicalizer must be independently testable",
	);
	const runCanonicalizer = (value) =>
		spawnSync(
			"bash",
			[
				"-c",
				`set -Eeuo pipefail\ndie() { printf 'ERROR: %s\\n' "$*" >&2; exit 1; }\n${canonicalizer}\ncanonical_image_id "$1"`,
				"canonical-image-id-test",
				value,
			],
			{ encoding: "utf8" },
		);

	const bare = runCanonicalizer(candidateConfigHex);
	assert.equal(bare.status, 0);
	assert.equal(bare.stdout, `sha256:${candidateConfigHex}\n`);

	const canonical = runCanonicalizer(`sha256:${candidateConfigHex}`);
	assert.equal(canonical.status, 0);
	assert.equal(canonical.stdout, `sha256:${candidateConfigHex}\n`);

	for (const invalid of [
		"",
		candidateConfigHex.slice(1),
		candidateConfigHex.toUpperCase(),
		`sha256:${candidateConfigHex.toUpperCase()}`,
		`sha512:${candidateConfigHex}`,
	]) {
		const rejected = runCanonicalizer(invalid);
		assert.notEqual(
			rejected.status,
			0,
			`must reject invalid image ID: ${invalid}`,
		);
		assert.match(rejected.stderr, /invalid local image ID/);
	}
	assert.match(buildScript, /tested_image_id="\$\(canonical_image_id "\$1"\)"/);
	assert.match(
		buildScript,
		/tagged_image_id="\$\(canonical_image_id "\$\{tagged_image_id\}"\)"/,
	);
});
