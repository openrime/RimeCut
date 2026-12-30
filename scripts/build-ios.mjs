import { spawnSync } from "node:child_process";
import {
	cp,
	mkdir,
	readdir,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

export const IOS_TARGETS = Object.freeze({
	aarch64: {
		rust: "aarch64-apple-ios",
		architecture: "arm64",
		platform: "IOS",
	},
	"aarch64-sim": {
		rust: "aarch64-apple-ios-sim",
		architecture: "arm64",
		platform: "IOSSIMULATOR",
	},
	x86_64: {
		rust: "x86_64-apple-ios",
		architecture: "x86_64",
		platform: "IOSSIMULATOR",
	},
});

export function runChecked(command, args, options = {}) {
	const result = spawnSync(command, args, { encoding: "utf8", ...options });
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(
			`${command} failed (${result.status}): ${result.stderr ?? ""}`,
		);
	return result.stdout ?? "";
}

function contained(root, candidate) {
	const relative = path.relative(root, candidate);
	return (
		relative !== "" &&
		relative !== ".." &&
		!relative.startsWith(`..${path.sep}`) &&
		!path.isAbsolute(relative)
	);
}

function plist(name, platform) {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>${name}</string>
<key>CFBundleIdentifier</key><string>org.rimecut.native.${name.replaceAll("_", "-")}</string>
<key>CFBundleName</key><string>${name}</string>
<key>CFBundlePackageType</key><string>FMWK</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>MinimumOSVersion</key><string>14.0</string>
<key>CFBundleSupportedPlatforms</key><array><string>${platform === "IOS" ? "iPhoneOS" : "iPhoneSimulator"}</string></array>
</dict></plist>`;
}

async function readJsonIfPresent(filePath) {
	try {
		return JSON.parse(await readFile(filePath, "utf8"));
	} catch (error) {
		if (error?.code === "ENOENT") return {};
		throw error;
	}
}

function mergeFrameworks(existing, generated) {
	const byName = new Map();
	for (const framework of [...existing, ...generated]) {
		if (typeof framework !== "string" || framework.length === 0) {
			throw new Error(
				"iOS bundle.frameworks entries must be non-empty strings",
			);
		}
		const name = path.basename(framework, ".framework");
		const previous = byName.get(name);
		if (previous && previous !== framework) {
			throw new Error(
				`Conflicting iOS framework identity ${name}: ${previous} vs ${framework}`,
			);
		}
		byName.set(name, framework);
	}
	return [...byName.values()];
}

function frameworkEntries(bundle, source) {
	const frameworks = bundle?.iOS?.frameworks ?? bundle?.ios?.frameworks;
	if (frameworks === undefined || frameworks === null) return [];
	if (!Array.isArray(frameworks)) {
		throw new Error(`${source} bundle.iOS.frameworks must be an array`);
	}
	return frameworks;
}

/** Package only manifest-owned staged libraries; never discover private sources. */
export async function prepareIosFrameworks({
	stageDirectory,
	outputDirectory,
	target = "aarch64",
	run = runChecked,
}) {
	const selected = IOS_TARGETS[target];
	if (!selected) throw new Error(`Unsupported iOS target: ${target}`);
	const frameworks = [];
	const names = new Set();
	const installNames = new Map();
	let entries;
	try {
		entries = await readdir(stageDirectory, { withFileTypes: true });
	} catch (error) {
		if (error.code === "ENOENT") return [];
		throw error;
	}
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		if (!entry.isDirectory())
			throw new Error(`Unexpected plugin stage entry: ${entry.name}`);
		const pluginRoot = await realpath(path.join(stageDirectory, entry.name));
		const manifest = JSON.parse(
			await readFile(path.join(pluginRoot, "package.json"), "utf8"),
		);
		const native = manifest["rimecut-native"];
		const platforms = manifest["rimecut-plugin"]?.platforms;
		if (
			!native ||
			(platforms && !platforms.includes("ios")) ||
			(native.platforms && !native.platforms.includes("ios"))
		)
			continue;
		for (const template of [
			native.artifact,
			...(native.runtimeArtifacts ?? []),
		]) {
			if (typeof template !== "string")
				throw new Error(`Invalid iOS artifact in ${entry.name}`);
			const artifact = template
				.replaceAll("{prefix}", "lib")
				.replaceAll("{ext}", "dylib");
			const source = await realpath(path.resolve(pluginRoot, artifact));
			if (!contained(path.join(pluginRoot, "dist", "native"), source))
				throw new Error(`iOS artifact escapes dist/native: ${artifact}`);
			const name = path.basename(source, ".dylib").replace(/^lib/, "");
			if (
				!source.endsWith(".dylib") ||
				!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) ||
				names.has(name)
			)
				throw new Error(`Invalid or duplicate iOS framework: ${name}`);
			names.add(name);
			const architectures = run("xcrun", ["lipo", "-archs", source])
				.trim()
				.split(/\s+/);
			const build = run("xcrun", ["vtool", "-show-build", source]);
			if (
				architectures.length !== 1 ||
				architectures[0] !== selected.architecture ||
				!new RegExp(`platform\\s+${selected.platform}\\b`).test(build)
			)
				throw new Error(
					`iOS binary does not match target ${target}: ${source}`,
				);
			const framework = path.join(outputDirectory, `${name}.framework`);
			await mkdir(framework, { recursive: true });
			const binary = path.join(framework, name);
			await cp(source, binary);
			run("xcrun", [
				"install_name_tool",
				"-id",
				`@rpath/${name}.framework/${name}`,
				binary,
			]);
			await writeFile(
				path.join(framework, "Info.plist"),
				plist(name, selected.platform),
			);
			frameworks.push(framework);
			installNames.set(
				path.basename(source),
				`@rpath/${name}.framework/${name}`,
			);
		}
	}
	for (const framework of frameworks) {
		const name = path.basename(framework, ".framework");
		const binary = path.join(framework, name);
		const dependencies = run("xcrun", ["otool", "-L", binary]);
		for (const line of dependencies.split("\n").slice(1)) {
			const dependency = line
				.trim()
				.match(/^(.*?) \(compatibility version /)?.[1];
			if (
				!dependency ||
				dependency === `@rpath/${name}.framework/${name}` ||
				dependency.startsWith("/usr/lib/") ||
				dependency.startsWith("/System/Library/")
			)
				continue;
			const replacement = installNames.get(path.basename(dependency));
			if (!replacement)
				throw new Error(
					`iOS framework has an unbundled dependency: ${dependency}`,
				);
			run("xcrun", [
				"install_name_tool",
				"-change",
				dependency,
				replacement,
				binary,
			]);
		}
	}
	return frameworks;
}

export async function buildIos({
	root = repositoryRoot,
	env = process.env,
	args = [],
	platform = process.platform,
	run = runChecked,
} = {}) {
	if (platform !== "darwin")
		throw new Error("iOS builds require macOS and Xcode");
	const target = env.RIMECUT_IOS_TARGET || "aarch64";
	if (!IOS_TARGETS[target])
		throw new Error(`Unsupported iOS target: ${target}`);
	if (
		args.some(
			(arg) =>
				arg === "--target" || arg === "-t" || arg.startsWith("--target="),
		)
	)
		throw new Error(
			"Select one matching native/host target with RIMECUT_IOS_TARGET",
		);
	const app = path.join(root, "apps", "tauri");
	const output = path.join(root, ".stage", "ios-frameworks", target);
	const frameworks = await prepareIosFrameworks({
		stageDirectory: path.join(app, "src-tauri", "resources", "plugins"),
		outputDirectory: output,
		target,
		run,
	});
	await mkdir(output, { recursive: true });
	// Keep vendor bytes out of the ordinary resource copy: iOS delivers executable
	// code exclusively as Xcode-embedded frameworks. Retain manifests and JS/WASM.
	const pluginResources = path.join(output, "plugins");
	await rm(pluginResources, { recursive: true, force: true });
	await mkdir(pluginResources, { recursive: true });
	const stage = path.join(app, "src-tauri", "resources", "plugins");
	try {
		await cp(stage, pluginResources, { recursive: true });
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	async function removeLooseLibraries(directory) {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const file = path.join(directory, entry.name);
			if (entry.isDirectory()) await removeLooseLibraries(file);
			else if (/\.(?:dylib|so|dll)$/.test(entry.name)) await rm(file);
		}
	}
	await removeLooseLibraries(pluginResources);
	const baseConfig = await readJsonIfPresent(
		path.join(app, "src-tauri", "tauri.conf.json"),
	);
	const iosConfig = await readJsonIfPresent(
		path.join(app, "src-tauri", "tauri.ios.conf.json"),
	);
	const existingFrameworks = [
		...frameworkEntries(baseConfig.bundle, "tauri.conf.json"),
		...frameworkEntries(iosConfig.bundle, "tauri.ios.conf.json"),
	];
	const allFrameworks = mergeFrameworks(existingFrameworks, frameworks);
	const config = path.join(output, "tauri.ios.plugins.json");
	await writeFile(
		config,
		JSON.stringify(
			{
				bundle: {
					iOS: { frameworks: allFrameworks, minimumSystemVersion: "14.0" },
					resources: {
						"resources/plugins/": null,
						[pluginResources]: "plugins/",
					},
				},
			},
			null,
			2,
		),
	);
	const cli = await realpath(
		path.join(app, "node_modules", "@tauri-apps", "cli", "tauri.js"),
	).catch(() =>
		path.join(root, "node_modules", "@tauri-apps", "cli", "tauri.js"),
	);
	const options = {
		cwd: app,
		env: { ...env, TAURI_ENV_PLATFORM: "ios" },
		stdio: "inherit",
	};
	// Regenerate the ignored Xcode project so the current framework list is
	// embedded and signed by Xcode, including removed/renamed plugin libraries.
	run(process.execPath, [cli, "ios", "init", "--ci", "-c", config], options);
	run(
		process.execPath,
		[cli, "ios", "build", "--target", target, "-c", config, ...args],
		options,
	);
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	buildIos({ args: process.argv.slice(2) }).catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
