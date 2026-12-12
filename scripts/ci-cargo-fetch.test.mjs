import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { fetchCargoDependencies } from "./ci-cargo-fetch.mjs";

test("fetches a locked Git dependency through mirror fallback then reuses its cache offline", () => {
	const root = mkdtempSync(join(tmpdir(), "rimecut-fetch-contract-"));
	const dep = join(root, "dependency");
	const project = join(root, "consumer");
	const mirrorRoot = join(root, "mirror");
	const originalConfig = join(root, "original-gitconfig");
	const seedConfig = join(root, "seed-gitconfig");
	const git = (args, cwd = root) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	try {
		mkdirSync(join(dep, "src"), { recursive: true });
		writeFileSync(
			join(dep, "Cargo.toml"),
			'[package]\nname = "fetch-fixture"\nversion = "0.1.0"\nedition = "2021"\n',
		);
		writeFileSync(join(dep, "src", "lib.rs"), "pub fn value() -> u32 { 42 }\n");
		git(["init"], dep);
		git(
			[
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.invalid",
				"add",
				".",
			],
			dep,
		);
		git(
			[
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.invalid",
				"commit",
				"-m",
				"fixture",
			],
			dep,
		);
		const revision = git(["rev-parse", "HEAD"], dep);
		mkdirSync(join(mirrorRoot, "rimecut-fixture"), { recursive: true });
		git([
			"clone",
			"--bare",
			dep,
			join(mirrorRoot, "rimecut-fixture", "dependency.git"),
		]);
		const mirror = `${pathToFileURL(mirrorRoot).href}/`;
		git([
			"config",
			"--file",
			seedConfig,
			`url.${mirror}.insteadOf`,
			"https://github.com/",
		]);
		mkdirSync(join(project, "src"), { recursive: true });
		writeFileSync(
			join(project, "Cargo.toml"),
			`[workspace]\n[package]\nname = "consumer"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nfetch-fixture = { git = "https://github.com/rimecut-fixture/dependency.git", rev = "${revision}" }\n`,
		);
		writeFileSync(
			join(project, "src", "lib.rs"),
			"pub fn value() -> u32 { fetch_fixture::value() }\n",
		);
		writeFileSync(originalConfig, "[user]\nname = Do Not Change\n");
		const env = {
			...process.env,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: originalConfig,
			GIT_TERMINAL_PROMPT: "0",
			CARGO_NET_GIT_FETCH_WITH_CLI: "true",
			CARGO_NET_OFFLINE: "false",
			CARGO_HOME: join(root, "cache"),
			RIMECUT_GIT_MIRROR_URL: mirror,
			RIMECUT_GITHUB_FETCH_TIMEOUT_SECONDS: "15",
			RIMECUT_GIT_MIRROR_FETCH_TIMEOUT_SECONDS: "30",
			HTTPS_PROXY: "http://127.0.0.1:1",
			HTTP_PROXY: "http://127.0.0.1:1",
			ALL_PROXY: "http://127.0.0.1:1",
		};
		execFileSync("cargo", ["generate-lockfile"], {
			cwd: project,
			env: {
				...env,
				CARGO_HOME: join(root, "seed-cache"),
				GIT_CONFIG_GLOBAL: seedConfig,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		const lockBefore = readFileSync(join(project, "Cargo.lock"), "utf8");
		fetchCargoDependencies({ root: project, env });
		assert.equal(readFileSync(join(project, "Cargo.lock"), "utf8"), lockBefore);
		assert.equal(
			readFileSync(originalConfig, "utf8"),
			"[user]\nname = Do Not Change\n",
		);
		// With all remote routes unavailable, the verified cache alone suffices.
		const { RIMECUT_GIT_MIRROR_URL: unusedMirror, ...withoutMirror } = env;
		fetchCargoDependencies({ root: project, env: withoutMirror });
		const value = execFileSync("cargo", ["check", "--locked", "--offline"], {
			cwd: project,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		assert.equal(typeof value, "string");
		assert.throws(
			() =>
				fetchCargoDependencies({
					root: project,
					env: {
						...withoutMirror,
						CARGO_HOME: join(root, "unavailable-cache"),
					},
				}),
			/RIMECUT_GIT_MIRROR_URL is empty/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("rejects invalid fetch timeouts before launching Cargo", () => {
	for (const value of ["0", "-1", "not-a-number"]) {
		assert.throws(
			() =>
				fetchCargoDependencies({
					env: { RIMECUT_GITHUB_FETCH_TIMEOUT_SECONDS: value },
				}),
			/positive number/,
		);
	}
});
