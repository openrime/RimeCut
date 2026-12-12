import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ciChromeProfileArgs } from "./ci-chrome-profile.mjs";

test("CI browser sessions are isolated and the cleanup command removes only the current job", async () => {
	const project = await mkdtemp(join(tmpdir(), "rimecut chrome ci-"));
	const environment = { CI_PROJECT_DIR: project, CI_JOB_ID: "123" };
	const profile = (env) =>
		ciChromeProfileArgs(env)[0].slice("--user-data-dir=".length);
	try {
		const first = profile(environment);
		const second = profile(environment);
		const otherJob = profile({ ...environment, CI_JOB_ID: "124" });
		assert.notEqual(first, second);
		assert.equal(dirname(first), dirname(second));
		assert.deepEqual(ciChromeProfileArgs({}), []);
		assert.throws(
			() => profile({ ...environment, CI_JOB_ID: ".." }),
			/numeric CI_JOB_ID/,
		);
		for (const directory of [first, second, otherJob]) {
			await mkdir(join(directory, "Default", "Cache"), { recursive: true });
			await writeFile(join(directory, "Default", "Cache", "data"), "cached");
		}
		const cleanup = () =>
			execFileSync(
				process.execPath,
				[fileURLToPath(new URL("./ci-chrome-profile.mjs", import.meta.url))],
				{
					env: { ...process.env, ...environment },
				},
			);
		cleanup();
		cleanup();
		await assert.rejects(readFile(join(first, "Default", "Cache", "data")), {
			code: "ENOENT",
		});
		await assert.rejects(readFile(join(second, "Default", "Cache", "data")), {
			code: "ENOENT",
		});
		assert.equal(
			await readFile(join(otherJob, "Default", "Cache", "data"), "utf8"),
			"cached",
		);
	} finally {
		await rm(project, { recursive: true, force: true });
	}
});
