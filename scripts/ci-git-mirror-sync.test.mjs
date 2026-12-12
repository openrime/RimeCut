import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const syncScript = join(repoRoot, "scripts", "ci-git-mirror-sync.sh");

function run(command, args, options = {}) {
	const result = spawnSync(command, args, { encoding: "utf8", ...options });
	assert.equal(
		result.status,
		0,
		`${command} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`,
	);
	return result.stdout.trim();
}

test("clones new mirrors and fetches later upstream commits", async () => {
	const directory = await mkdtemp(join(tmpdir(), "rimecut-mirror-sync-"));
	const work = join(directory, "work");
	const upstream = join(directory, "upstream.git");
	const mirrorRoot = join(directory, "mirror");
	const manifest = join(directory, "repositories.txt");
	await mkdir(work);

	run("git", ["init", "--bare", upstream]);
	run("git", ["init"], { cwd: work });
	run("git", ["config", "user.name", "CI Test"], { cwd: work });
	run("git", ["config", "user.email", "ci-test@example.invalid"], {
		cwd: work,
	});
	await writeFile(join(work, "value.txt"), "one\n");
	run("git", ["add", "value.txt"], { cwd: work });
	run("git", ["commit", "-m", "first"], { cwd: work });
	run("git", ["remote", "add", "origin", upstream], { cwd: work });
	run("git", ["push", "origin", "HEAD:refs/heads/main"], { cwd: work });
	await writeFile(manifest, `example/dependency.git file://${upstream}\n`);

	const environment = {
		...process.env,
		RIMECUT_GIT_MIRROR_ALLOW_FILE_URLS: "true",
		RIMECUT_GIT_MIRROR_REPOSITORIES_FILE: manifest,
		RIMECUT_GIT_MIRROR_ROOT: mirrorRoot,
	};
	run("bash", [syncScript], { env: environment });
	const mirror = join(mirrorRoot, "example", "dependency.git");
	const firstCommit = run("git", [
		"--git-dir",
		mirror,
		"rev-parse",
		"refs/heads/main",
	]);

	await writeFile(join(work, "value.txt"), "two\n");
	run("git", ["add", "value.txt"], { cwd: work });
	run("git", ["commit", "-m", "second"], { cwd: work });
	run("git", ["push", "origin", "HEAD:refs/heads/main"], { cwd: work });
	run("bash", [syncScript], { env: environment });
	const secondCommit = run("git", [
		"--git-dir",
		mirror,
		"rev-parse",
		"refs/heads/main",
	]);

	assert.notEqual(firstCommit, secondCommit);
	assert.equal(secondCommit, run("git", ["-C", work, "rev-parse", "HEAD"]));
	await rm(directory, { recursive: true, force: true });
});

test("rejects mirror paths that can escape the configured root", async () => {
	const directory = await mkdtemp(
		join(tmpdir(), "rimecut-mirror-sync-invalid-"),
	);
	const manifest = join(directory, "repositories.txt");
	await writeFile(
		manifest,
		"../outside.git https://github.com/example/outside.git\n",
	);
	const result = spawnSync("bash", [syncScript], {
		encoding: "utf8",
		env: {
			...process.env,
			RIMECUT_GIT_MIRROR_REPOSITORIES_FILE: manifest,
			RIMECUT_GIT_MIRROR_ROOT: join(directory, "mirror"),
		},
	});
	assert.equal(result.status, 1);
	assert.match(result.stdout, /invalid relative mirror path/);
	await rm(directory, { recursive: true, force: true });
});
