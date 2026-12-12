import {
	mkdir,
	readFile,
	realpath,
	symlink,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Share the registry policy already used by the maintained CI image rather
// than choosing another machine-specific mirror for Windows.
const configUrl = new URL(
	"../ci/images/base/cargo-config.toml",
	import.meta.url,
);

/** Isolate job configuration while retaining Cargo's locked dependency stores. */
export async function prepareWindowsCargoHome(env = process.env) {
	let config = await readFile(configUrl, "utf8");
	if (
		env.RIMECUT_REQUIRE_CARGO_VENDOR === "1" &&
		!(env.CI_PROJECT_DIR && env.CI_PIPELINE_ID && env.CI_COMMIT_SHA)
	)
		throw new Error("Cargo source artifact requires job provenance");
	if (env.CI_PROJECT_DIR && env.CI_PIPELINE_ID && env.CI_COMMIT_SHA) {
		const root = path.resolve(env.CI_PROJECT_DIR);
		const directory = path.join(root, "ci-results", "cargo-source");
		try {
			const manifest = JSON.parse(
				await readFile(path.join(directory, "manifest.json"), "utf8"),
			);
			const lock = await readFile(path.join(root, "Cargo.lock"));
			const sourceConfig = await readFile(
				path.join(directory, "source-config.toml"),
				"utf8",
			);
			if (
				manifest.version !== 1 ||
				manifest.commit !== env.CI_COMMIT_SHA ||
				String(manifest.pipeline) !== env.CI_PIPELINE_ID ||
				manifest.lockSha256 !==
					createHash("sha256").update(lock).digest("hex") ||
				manifest.sourceConfigSha256 !==
					createHash("sha256").update(sourceConfig).digest("hex")
			)
				throw new Error("Cargo source artifact provenance or lock mismatch");
			const vendor = await realpath(path.join(directory, "vendor"));
			if (!vendor.startsWith(`${await realpath(root)}${path.sep}`))
				throw new Error("Cargo vendor source escapes checkout");
			let directories = 0;
			config = sourceConfig.replace(/^[\t ]*directory\s*=.*$/gm, () => {
				directories++;
				return `directory = ${JSON.stringify(vendor.replaceAll("\\", "/"))}`;
			});
			if (directories !== 1)
				throw new Error(
					"Cargo vendor configuration must contain exactly one directory source",
				);
			config += "\n[net]\noffline = true\n";
		} catch (error) {
			if (error.code !== "ENOENT" || env.RIMECUT_REQUIRE_CARGO_VENDOR === "1")
				throw error;
		}
	}
	if (!env.LOCALAPPDATA || !/^\d+$/.test(env.CI_JOB_ID ?? "")) {
		throw new Error("LOCALAPPDATA and a numeric CI_JOB_ID are required");
	}
	const version = env.RIMECUT_NATIVE_CACHE_VERSION ?? "2026.08.1";
	if (!/^[\w.-]+$/.test(version) || version === "." || version === "..") {
		throw new Error("invalid native cache version");
	}
	const jobHome = path.resolve(
		env.LOCALAPPDATA,
		"rimecut-ci",
		"windows-amd64",
		version,
		"cargo-jobs",
		env.CI_JOB_ID,
	);
	const originalHome = path.resolve(
		env.CARGO_HOME ?? path.join(homedir(), ".cargo"),
	);
	await mkdir(jobHome, { recursive: true });
	const configPath = path.join(jobHome, "config.toml");
	try {
		await writeFile(configPath, config, { flag: "wx" });
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		if ((await readFile(configPath, "utf8")) !== config)
			throw new Error("job Cargo configuration differs from the CI contract");
	}
	if (originalHome === jobHome) return jobHome;
	for (const directory of ["registry", "git"]) {
		const source = path.join(originalHome, directory);
		const destination = path.join(jobHome, directory);
		await mkdir(source, { recursive: true });
		try {
			await symlink(source, destination, "junction");
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			if ((await realpath(destination)) !== (await realpath(source)))
				throw new Error(`job Cargo ${directory} points to another cache`);
		}
	}
	return jobHome;
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
	prepareWindowsCargoHome()
		.then((home) => console.log(home))
		.catch((error) => {
			console.error(error.message);
			process.exitCode = 1;
		});
}
