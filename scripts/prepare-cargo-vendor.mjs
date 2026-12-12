import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export async function prepareCargoVendor(root, env = process.env) {
	const directory = path.join(root, "ci-results", "cargo-source");
	await mkdir(path.join(directory, "vendor"), { recursive: true });
	const lock = await readFile(path.join(root, "Cargo.lock"));
	const result = spawnSync(
		"cargo",
		[
			"vendor",
			"--locked",
			"--versioned-dirs",
			"--respect-source-config",
			path.join(directory, "vendor"),
		],
		{
			cwd: root,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(`cargo vendor failed: ${result.status}`);
	await writeFile(path.join(directory, "source-config.toml"), result.stdout);
	await writeFile(
		path.join(directory, "manifest.json"),
		`${JSON.stringify(
			{
				version: 1,
				commit: env.CI_COMMIT_SHA,
				pipeline: env.CI_PIPELINE_ID,
				lockSha256: createHash("sha256").update(lock).digest("hex"),
				sourceConfigSha256: createHash("sha256")
					.update(result.stdout)
					.digest("hex"),
			},
			null,
			2,
		)}\n`,
	);
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
	prepareCargoVendor(
		path.resolve(fileURLToPath(new URL("..", import.meta.url))),
	).catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
