import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stagePlugins } from "./stage-plugins.mjs";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

await stagePlugins({ repositoryDirectory: repositoryRoot });

const targetRoots = new Set([path.join(repositoryRoot, ".cargo-targets")]);
if (process.env.CARGO_TARGET_DIR) {
	targetRoots.add(path.resolve(repositoryRoot, process.env.CARGO_TARGET_DIR));
}

const runtimePluginDirectories = [];
for (const targetRoot of targetRoots) {
	for (const profile of ["debug", "release"]) {
		runtimePluginDirectories.push(path.join(targetRoot, profile, "plugins"));
	}

	let entries = [];
	try {
		entries = await readdir(targetRoot, { withFileTypes: true });
	} catch {
		continue;
	}
	for (const entry of entries) {
		if (
			!entry.isDirectory() ||
			entry.name === "debug" ||
			entry.name === "release"
		) {
			continue;
		}
		for (const profile of ["debug", "release"]) {
			runtimePluginDirectories.push(
				path.join(targetRoot, entry.name, profile, "plugins"),
			);
		}
	}
}

for (const directory of runtimePluginDirectories) {
	await rm(directory, { recursive: true, force: true });
}

console.log(
	`[clean-plugins] cleared ${runtimePluginDirectories.length} runtime plugin locations`,
);
