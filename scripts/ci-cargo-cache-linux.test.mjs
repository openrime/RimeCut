import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	lstat,
	mkdtemp,
	readFile,
	readlink,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const bashPath = (path) => path.replaceAll("\\", "/");
const helper = bashPath(join(import.meta.dirname, "ci-cargo-cache-linux.sh"));

test(
	"keeps Cargo configuration job-local while reusing dependency storage",
	{ skip: process.platform === "win32" ? "Linux Bash helper requires the Linux CI runner" : false },
	async () => {
		const root = await mkdtemp(join(tmpdir(), "rimecut-cargo-home-contract-"));
		const cargoHome = bashPath(join(root, "job-cargo-home"));
		const dependencyCache = bashPath(join(root, "dependency-cache"));
		const baseConfig = bashPath(join(root, "base-config.toml"));
		await writeFile(baseConfig, "[net]\nretry = 0\n");
		const run = () =>
			spawnSync(
				"bash",
				["-c", 'source "$1"; ci_prepare_job_cargo_home', "bash", helper],
				{
					encoding: "utf8",
					env: {
						...process.env,
						CARGO_HOME: cargoHome,
						RIMECUT_CARGO_CACHE_DIR: dependencyCache,
						RIMECUT_BASE_CARGO_CONFIG: baseConfig,
					},
				},
			);
		try {
			const cold = run();
			assert.equal(cold.status, 0, cold.stderr);
			await writeFile(join(root, "job-cargo-home", "config.toml"), "stale config\n");
			const warm = run();
			assert.equal(warm.status, 0, warm.stderr);
			assert.equal(await readFile(join(root, "job-cargo-home", "config.toml"), "utf8"), "[net]\nretry = 0\n");
			assert.equal((await lstat(join(root, "job-cargo-home", "registry"))).isSymbolicLink(), true);
			assert.equal((await lstat(join(root, "job-cargo-home", "git"))).isSymbolicLink(), true);
			assert.equal(await readlink(join(root, "job-cargo-home", "registry")), join(root, "dependency-cache", "registry"));
			assert.equal(await readlink(join(root, "job-cargo-home", "git")), join(root, "dependency-cache", "git"));
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);

test("rejects a shared mutable Cargo home", { skip: process.platform === "win32" ? "Linux Bash helper requires the Linux CI runner" : false }, () => {
	const result = spawnSync(
		"bash",
		["-c", 'source "$1"; ci_prepare_job_cargo_home', "bash", helper],
		{
			encoding: "utf8",
			env: {
				...process.env,
				CARGO_HOME: "/tmp/same-cargo-cache",
				RIMECUT_CARGO_CACHE_DIR: "/tmp/same-cargo-cache",
			},
		},
	);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /job-local and separate/);
});

test("defines the Linux Cargo cache isolation contract", async () => {
	const script = await readFile(helper, "utf8");
	assert.match(script, /CARGO_HOME/);
	assert.match(script, /RIMECUT_CARGO_CACHE_DIR/);
	assert.match(script, /ln -s/);
});

