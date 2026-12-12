import { execFileSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensurePinnedBun } from "./with-bun.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const apiDir = join(repoRoot, "packages/api");
const templateDir = join(repoRoot, "plugin-dev-template");
const bun = await ensurePinnedBun();
// Preserve pack/install evidence outside the checkout's source tree.
const evidenceRoot = join(
	repoRoot,
	".thinkrail/context/_work/api-package-verification",
);
mkdirSync(evidenceRoot, { recursive: true });
const workDir = mkdtempSync(join(evidenceRoot, "run-"));

function run(command, args, cwd) {
	// The bootstrap CLI intentionally runs at repoRoot. Execute its pinned
	// binary directly here so each independent package/consumer owns its cwd.
	if (
		command === "node" &&
		args[0] === join(repoRoot, "scripts/with-bun.mjs")
	) {
		command = bun;
		args = args.slice(2);
		const cwdIndex = args.indexOf("--cwd");
		if (cwdIndex >= 0) {
			cwd = args[cwdIndex + 1];
			args.splice(cwdIndex, 2);
		}
	}
	const output = execFileSync(command, args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, CI: "false" },
	});
	if (output.trim()) console.log(output.trim());
}

function packDirectory(directory, destination) {
	const output = execFileSync(
		"npm",
		["pack", "--json", "--ignore-scripts", "--pack-destination", destination],
		{ cwd: directory, encoding: "utf8", shell: process.platform === "win32" },
	);
	const jsonStart = output.lastIndexOf("\n[");
	const [{ filename }] = JSON.parse(
		jsonStart >= 0 ? output.slice(jsonStart + 1) : output,
	);
	if (!filename)
		throw new Error(`npm pack returned no artifact for ${directory}`);
	return join(destination, filename);
}

async function installCleanConsumer({ name, tarballs, probe }) {
	const consumer = join(workDir, `${name}-consumer`);
	await import("node:fs/promises").then(({ mkdir }) =>
		mkdir(consumer, { recursive: true }),
	);
	writeFileSync(
		join(consumer, "package.json"),
		JSON.stringify({
			name: `rimecut-${name}-consumer`,
			private: true,
			type: "module",
		}),
	);
	run(
		"npm",
		[
			"install",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			"--package-lock=false",
			...tarballs,
		],
		consumer,
	);
	for (const tarball of tarballs) {
		if (!readFileSync(tarball).length)
			throw new Error(`empty package artifact: ${tarball}`);
	}
	writeFileSync(join(consumer, "index.mjs"), probe);
	run("node", ["index.mjs"], consumer);
}

try {
	run(
		"node",
		[
			join(repoRoot, "scripts/with-bun.mjs"),
			"bun",
			"--cwd",
			apiDir,
			"run",
			"build",
		],
		apiDir,
	);
	const apiPackDirectory = join(workDir, "api-pack");
	const contractPackage = join(repoRoot, "packages/tracking-contract");
	const contractPackDirectory = join(workDir, "tracking-contract-pack");
	const inferencePackage = join(repoRoot, "packages/inference-contract");
	const inferencePackDirectory = join(workDir, "inference-contract-pack");
	const trackingPackage = join(repoRoot, "packages/plugin-tracking");
	const trackingPackDirectory = join(workDir, "plugin-tracking-pack");
	const providerPackage = join(repoRoot, "packages/provider-tracking-yolov8n");
	const providerPackDirectory = join(workDir, "provider-tracking-pack");
	for (const directory of [
		apiPackDirectory,
		contractPackDirectory,
		inferencePackDirectory,
		trackingPackDirectory,
		providerPackDirectory,
	]) {
		await import("node:fs/promises").then(({ mkdir }) =>
			mkdir(directory, { recursive: true }),
		);
	}
	const apiTarball = packDirectory(apiDir, apiPackDirectory);
	run(
		"node",
		[
			join(repoRoot, "scripts/with-bun.mjs"),
			"bun",
			"--cwd",
			contractPackage,
			"run",
			"build",
		],
		contractPackage,
	);
	run(
		"node",
		[
			join(repoRoot, "scripts/with-bun.mjs"),
			"bun",
			"--cwd",
			inferencePackage,
			"run",
			"build",
		],
		inferencePackage,
	);
	const contractTarball = packDirectory(contractPackage, contractPackDirectory);
	const inferenceTarball = packDirectory(
		inferencePackage,
		inferencePackDirectory,
	);
	await installCleanConsumer({
		name: "tracking-contract",
		tarballs: [apiTarball, contractTarball],
		probe: `import "@rimecut/api"; import "@rimecut/tracking-contract";`,
	});
	await installCleanConsumer({
		name: "inference-contract",
		tarballs: [apiTarball, inferenceTarball],
		probe: `import "@rimecut/api"; import "@rimecut/inference-contract";`,
	});

	run(
		"node",
		[
			join(repoRoot, "scripts/with-bun.mjs"),
			"bun",
			"--cwd",
			trackingPackage,
			"run",
			"build",
		],
		trackingPackage,
	);
	const trackingTarball = packDirectory(trackingPackage, trackingPackDirectory);
	await installCleanConsumer({
		name: "plugin-tracking",
		tarballs: [apiTarball, contractTarball, trackingTarball],
		probe: `import feature from "@rimecut/plugin-tracking";\nif (feature.id !== "tracking" || typeof feature.init !== "function") throw new Error("tracking plugin export is invalid");\n`,
	});

	run(
		"node",
		[
			join(repoRoot, "scripts/with-bun.mjs"),
			"bun",
			"--cwd",
			providerPackage,
			"run",
			"build",
		],
		providerPackage,
	);
	const providerTarball = packDirectory(providerPackage, providerPackDirectory);
	await installCleanConsumer({
		name: "provider-tracking-yolov8n",
		tarballs: [apiTarball, contractTarball, inferenceTarball, providerTarball],
		probe: `import provider from "@rimecut/provider-tracking-yolov8n";\nif (provider.id !== "org.rimecut.tracking-yolov8n" || typeof provider.getProviders !== "function") throw new Error("tracking provider export is invalid");\n`,
	});

	const pluginDir = join(workDir, "plugin");
	cpSync(templateDir, pluginDir, {
		recursive: true,
		filter: (source) =>
			!source.endsWith("SPEC.md") &&
			!source.includes(`${join(templateDir, "node_modules")}`) &&
			!source.includes(`${join(templateDir, "dist")}`),
	});
	const manifestPath = join(pluginDir, "package.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	manifest.devDependencies["@rimecut/api"] = `file:${apiTarball}`;
	manifest.peerDependencies["@rimecut/api"] = `file:${apiTarball}`;
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

	run(
		"node",
		[
			join(repoRoot, "scripts/with-bun.mjs"),
			"bun",
			"install",
			"--cwd",
			pluginDir,
		],
		repoRoot,
	);
	run(
		"node",
		[
			join(repoRoot, "scripts/with-bun.mjs"),
			"bun",
			"--cwd",
			pluginDir,
			"run",
			"typecheck",
		],
		pluginDir,
	);
	run(
		"node",
		[
			join(repoRoot, "scripts/with-bun.mjs"),
			"bun",
			"--cwd",
			pluginDir,
			"run",
			"build",
		],
		pluginDir,
	);

	const apiEntry = join(pluginDir, "node_modules/@rimecut/api/dist/index.js");
	const api = await import(pathToFileURL(apiEntry).href);
	if (api.PLUGIN_API_VERSION !== "0.5.0") {
		throw new Error(`unexpected Plugin API version: ${api.PLUGIN_API_VERSION}`);
	}

	const pluginEntry = join(pluginDir, "dist/index.js");
	const imported = await import(pathToFileURL(pluginEntry).href);
	const feature = imported.default;
	if (feature?.id !== "example" || feature.getHandlers().length !== 2) {
		throw new Error(
			"external plugin artifact did not expose the expected feature",
		);
	}

	console.log(
		"API and tracking contract packages installed in clean consumers; external plugin template verified.",
	);
} finally {
	// Evidence is intentionally retained under .thinkrail/context/_work.
}
