#!/usr/bin/env node

import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { arch, env, exit, pid, platform } from "node:process";
import { spawnSync } from "node:child_process";
import { downloadVerified } from "./download-verified.mjs";

const VERSION = "0.17.0";
const TARGETS = {
	"darwin-arm64": {
		target: "aarch64-apple-darwin",
		sha256: "0c560bfba31aef5bdfb4fb3d2677f6e61d71c5c00952f2a83344f47aa31f00f1",
		executable: "sccache",
	},
	"win32-x64": {
		target: "x86_64-pc-windows-msvc",
		sha256: "caf1932d76a909c909b7a2e41443cdfe3c79a49a380da1a22fa422e1d00d3ca7",
		executable: "sccache.exe",
	},
};

function validExecutable(path) {
	if (!existsSync(path)) return false;
	const result = spawnSync(path, ["--version"], { encoding: "utf8" });
	return result.status === 0 && result.stdout.includes(`sccache ${VERSION}`);
}

async function main() {
	const descriptor = TARGETS[`${platform}-${arch}`];
	if (!descriptor) throw new Error(`unsupported CI host: ${platform}-${arch}`);
	const root = resolve(
		env.RIMECUT_CI_TOOL_CACHE ??
			join(env.LOCALAPPDATA ?? env.HOME ?? ".", ".cache", "rimecut-ci-tools"),
	);
	const installDirectory = join(
		root,
		`sccache-${VERSION}-${descriptor.target}`,
	);
	const executable = join(installDirectory, descriptor.executable);
	if (!validExecutable(executable)) {
		rmSync(installDirectory, { recursive: true, force: true });
		mkdirSync(installDirectory, { recursive: true });
		const archive = join(
			root,
			`sccache-${VERSION}-${descriptor.target}-${pid}.tar.gz`,
		);
		const extractDirectory = join(root, `sccache-extract-${pid}`);
		try {
			const url = `https://github.com/mozilla/sccache/releases/download/v${VERSION}/sccache-v${VERSION}-${descriptor.target}.tar.gz`;
			await downloadVerified({
				url,
				destination: archive,
				expectedSha256: descriptor.sha256,
			});
			mkdirSync(extractDirectory, { recursive: true });
			const extracted = spawnSync(
				"tar",
				["-xzf", archive, "-C", extractDirectory],
				{
					stdio: "inherit",
				},
			);
			if (extracted.status !== 0)
				throw new Error(`tar exited with status ${extracted.status}`);
			const source = join(
				extractDirectory,
				`sccache-v${VERSION}-${descriptor.target}`,
				descriptor.executable,
			);
			if (!existsSync(source))
				throw new Error("archive did not contain sccache");
			renameSync(source, executable);
			if (platform !== "win32") chmodSync(executable, 0o755);
		} finally {
			rmSync(archive, { force: true });
			rmSync(extractDirectory, { recursive: true, force: true });
		}
	}
	if (!validExecutable(executable))
		throw new Error("prepared sccache is not executable");
	process.stdout.write(`${executable}\n`);
}

main().catch((error) => {
	console.error(
		`prepare-sccache: ${error instanceof Error ? error.message : error}`,
	);
	exit(1);
});
