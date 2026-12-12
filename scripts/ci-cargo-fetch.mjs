import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

function timeout(env, name, fallback) {
	const seconds = Number(env[name] ?? fallback);
	if (!Number.isFinite(seconds) || seconds <= 0) {
		throw new Error(`${name} must be a positive number of seconds`);
	}
	return seconds * 1000;
}

// macOS jobs cannot use the Linux helper's flock, GNU timeout and Bash arrays.
// Cargo owns cache locking, source identity and checksum validation.
export function fetchCargoDependencies({
	root = repositoryRoot,
	env = process.env,
} = {}) {
	const args = [
		"fetch",
		"--manifest-path",
		join(root, "Cargo.toml"),
		"--locked",
	];
	const baseEnv = { ...env, CARGO_NET_GIT_FETCH_WITH_CLI: "true" };
	const offlineEnv = { ...baseEnv, CARGO_NET_OFFLINE: "true" };
	const fetch = (fetchEnv, timeoutMs) => {
		const result = spawnSync("cargo", args, {
			cwd: root,
			env: fetchEnv,
			stdio: "inherit",
			timeout: timeoutMs,
		});
		if (result.error) console.warn(`cargo-fetch: ${result.error.message}`);
		return result.status === 0;
	};
	const githubTimeout = timeout(
		env,
		"RIMECUT_GITHUB_FETCH_TIMEOUT_SECONDS",
		90,
	);
	const mirrorTimeout = timeout(
		env,
		"RIMECUT_GIT_MIRROR_FETCH_TIMEOUT_SECONDS",
		600,
	);
	console.log("cargo-fetch: checking the locked dependency cache offline");
	if (fetch(offlineEnv, githubTimeout)) return;
	console.log(
		"cargo-fetch: fetching locked dependencies from their original sources",
	);
	const onlineEnv = {
		...baseEnv,
		CARGO_NET_OFFLINE: "false",
		CARGO_NET_RETRY: "0",
	};
	if (fetch(onlineEnv, githubTimeout) && fetch(offlineEnv, githubTimeout))
		return;
	const mirror = env.RIMECUT_GIT_MIRROR_URL;
	if (!mirror) {
		throw new Error("Cargo fetch failed and RIMECUT_GIT_MIRROR_URL is empty");
	}
	const directory = mkdtempSync(join(tmpdir(), "rimecut-cargo-fetch-"));
	try {
		const config = join(directory, "gitconfig");
		const prefix = mirror.endsWith("/") ? mirror : `${mirror}/`;
		const configured = spawnSync(
			"git",
			[
				"config",
				"--file",
				config,
				`url.${prefix}.insteadOf`,
				"https://github.com/",
			],
			{ env: baseEnv, stdio: "inherit" },
		);
		if (configured.error) throw configured.error;
		if (configured.status !== 0)
			throw new Error("Unable to configure the temporary Git mirror");
		console.log(
			"cargo-fetch: original source fetch failed; trying the configured Git mirror",
		);
		if (
			!fetch({ ...onlineEnv, GIT_CONFIG_GLOBAL: config }, mirrorTimeout) ||
			!fetch(offlineEnv, githubTimeout)
		) {
			throw new Error(
				"Locked Cargo dependencies remain unavailable after Git mirror fallback",
			);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
	try {
		fetchCargoDependencies();
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
