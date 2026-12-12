import { cp, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { collectStagedScriptGraph } from "./staged-module-graph.mjs";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

let validateCanonicalManifest;

async function canonicalManifestValidator() {
	if (validateCanonicalManifest) return validateCanonicalManifest;
	const apiUrl = process.versions.bun
		? new URL("../packages/api/src/plugin-manifest.ts", import.meta.url)
		: new URL("../packages/api/dist/index.js", import.meta.url);
	try {
		({ validatePluginManifest: validateCanonicalManifest } = await import(
			apiUrl.href
		));
	} catch (error) {
		throw new Error(
			`Cannot validate external plugin manifests: build @rimecut/api first (${apiUrl.pathname})`,
			{ cause: error },
		);
	}
	return validateCanonicalManifest;
}

export const DEFAULT_STAGE_DIRECTORY = "apps/tauri/src-tauri/resources/plugins";

export function targetPlatform() {
	const configured = process.env.TAURI_ENV_PLATFORM;
	if (configured === "darwin") return "macos";
	if (
		["windows", "macos", "linux", "ios", "android", "web"].includes(configured)
	) {
		return configured;
	}
	if (process.platform === "win32") return "windows";
	if (process.platform === "darwin") return "macos";
	return "linux";
}

export function assertPlatformArtifacts(platform, artifactPaths) {
	if (platform === "windows") return;
	const forbidden = artifactPaths.find(
		(artifact) =>
			/\.dll$/i.test(String(artifact)) || /solver/i.test(String(artifact)),
	);
	if (forbidden) {
		throw new Error(
			`non-Windows plugin staging cannot include Windows solver artifact: ${forbidden}`,
		);
	}
}

function requirePluginId(manifest, manifestPath) {
	const id = manifest?.["rimecut-plugin"]?.id;
	if (typeof id !== "string" || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(id)) {
		throw new Error(`${manifestPath}: rimecut-plugin.id is invalid`);
	}
	return id;
}

function requireRelativeMain(manifest, pluginDirectory, manifestPath) {
	const main = manifest?.main;
	if (typeof main !== "string" || main.length === 0 || path.isAbsolute(main)) {
		throw new Error(`${manifestPath}: main must be a non-empty relative path`);
	}

	const resolvedMain = path.resolve(pluginDirectory, main);
	const relativeToPlugin = path.relative(pluginDirectory, resolvedMain);
	if (
		relativeToPlugin.startsWith(`..${path.sep}`) ||
		relativeToPlugin === ".." ||
		path.isAbsolute(relativeToPlugin)
	) {
		throw new Error(
			`${manifestPath}: main must stay within the plugin directory`,
		);
	}

	const relativeToDist = path.relative(
		path.join(pluginDirectory, "dist"),
		resolvedMain,
	);
	if (
		relativeToDist.startsWith(`..${path.sep}`) ||
		relativeToDist === ".." ||
		path.isAbsolute(relativeToDist)
	) {
		throw new Error(`${manifestPath}: main must point inside dist/`);
	}

	return resolvedMain;
}

function resolveNativeArtifact(
	manifest,
	pluginDirectory,
	manifestPath,
	platform,
) {
	const native = manifest?.["rimecut-native"];
	if (native === undefined) return null;
	if (!native || typeof native !== "object" || Array.isArray(native)) {
		throw new Error(`${manifestPath}: rimecut-native must be an object`);
	}
	if (typeof native.artifact !== "string" || native.artifact.length === 0) {
		throw new Error(`${manifestPath}: rimecut-native.artifact is required`);
	}
	if (native.platforms !== undefined) {
		if (
			!Array.isArray(native.platforms) ||
			native.platforms.length === 0 ||
			native.platforms.some(
				(value) =>
					typeof value !== "string" ||
					!["windows", "macos", "linux", "ios", "android"].includes(value),
			)
		) {
			throw new Error(
				`${manifestPath}: rimecut-native.platforms must contain supported native platforms`,
			);
		}
		if (!native.platforms.includes(platform)) return null;
	}
	const extension =
		platform === "windows"
			? "dll"
			: platform === "macos" || platform === "ios"
				? "dylib"
				: "so";
	const prefix = platform === "windows" ? "" : "lib";
	const artifact = native.artifact
		.replaceAll("{prefix}", prefix)
		.replaceAll("{ext}", extension);
	if (path.isAbsolute(artifact)) {
		throw new Error(
			`${manifestPath}: rimecut-native.artifact must be relative`,
		);
	}
	const resolved = path.resolve(pluginDirectory, artifact);
	const nativeDirectory = path.join(pluginDirectory, "dist", "native");
	const relativeToNative = path.relative(nativeDirectory, resolved);
	if (
		relativeToNative === ".." ||
		relativeToNative.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relativeToNative)
	) {
		throw new Error(
			`${manifestPath}: rimecut-native.artifact must point inside dist/native/`,
		);
	}
	return resolved;
}

function resolveNativeRuntimeArtifacts(
	manifest,
	pluginDirectory,
	manifestPath,
	platform,
) {
	const native = manifest?.["rimecut-native"];
	if (native?.runtimeArtifacts === undefined) return [];
	if (native.platforms && !native.platforms.includes(platform)) return [];
	if (!Array.isArray(native.runtimeArtifacts)) {
		throw new Error(
			`${manifestPath}: rimecut-native.runtimeArtifacts must be an array`,
		);
	}
	const nativeDirectory = path.join(pluginDirectory, "dist", "native");
	const extension =
		platform === "windows"
			? ".dll"
			: platform === "macos" || platform === "ios"
				? ".dylib"
				: ".so";
	const seen = new Set();
	return native.runtimeArtifacts.map((artifact) => {
		if (
			typeof artifact !== "string" ||
			artifact.length === 0 ||
			path.isAbsolute(artifact) ||
			path.extname(artifact).toLowerCase() !== extension
		) {
			throw new Error(
				`${manifestPath}: native runtime artifact must be a relative ${extension} path`,
			);
		}
		const resolved = path.resolve(pluginDirectory, artifact);
		const relativeToNative = path.relative(nativeDirectory, resolved);
		if (
			relativeToNative === ".." ||
			relativeToNative.startsWith(`..${path.sep}`) ||
			path.isAbsolute(relativeToNative)
		) {
			throw new Error(
				`${manifestPath}: native runtime artifact must stay inside dist/native/`,
			);
		}
		if (seen.has(resolved)) {
			throw new Error(`${manifestPath}: native runtime artifact is duplicated`);
		}
		seen.add(resolved);
		return resolved;
	});
}

function resolveWasmArtifacts(manifest, pluginDirectory, manifestPath) {
	const resources = manifest?.["rimecut-plugin"]?.wasm;
	if (resources === undefined) return [];
	if (!Array.isArray(resources)) {
		throw new Error(`${manifestPath}: rimecut-plugin.wasm must be an array`);
	}
	return resources.map((resource) => {
		const binary = resource?.binary;
		if (typeof binary !== "string" || path.isAbsolute(binary)) {
			throw new Error(`${manifestPath}: wasm binary must be a relative path`);
		}
		const resolved = path.resolve(pluginDirectory, binary);
		const relative = path.relative(pluginDirectory, resolved);
		if (
			relative === ".." ||
			relative.startsWith(`..${path.sep}`) ||
			path.isAbsolute(relative) ||
			path.extname(resolved) !== ".wasm"
		) {
			throw new Error(
				`${manifestPath}: wasm binary must stay inside the plugin`,
			);
		}
		return resolved;
	});
}

function resolveAssetArtifacts(manifest, pluginDirectory, manifestPath) {
	const resources = manifest?.["rimecut-plugin"]?.assets;
	if (resources === undefined) return [];
	if (!Array.isArray(resources)) {
		throw new Error(`${manifestPath}: rimecut-plugin.assets must be an array`);
	}
	return resources.map((resource) => {
		if (typeof resource !== "string" || path.isAbsolute(resource)) {
			throw new Error(`${manifestPath}: asset must be a relative path`);
		}
		const resolved = path.resolve(pluginDirectory, resource);
		const relative = path.relative(pluginDirectory, resolved);
		if (
			relative === ".." ||
			relative.startsWith(`..${path.sep}`) ||
			path.isAbsolute(relative)
		) {
			throw new Error(`${manifestPath}: asset must stay inside the plugin`);
		}
		return resolved;
	});
}

async function loadPlugin(
	repositoryDirectory,
	pluginDirectory,
	{
		expectedId,
		validateCanonicalManifest = false,
		platform = targetPlatform(),
	} = {},
) {
	const sourceDirectory = path.resolve(repositoryDirectory, pluginDirectory);
	const manifestPath = path.join(sourceDirectory, "package.json");
	let manifest;
	try {
		manifest = JSON.parse(await readFile(manifestPath, "utf8"));
	} catch (error) {
		throw new Error(`Failed to read ${manifestPath}: ${error.message}`, {
			cause: error,
		});
	}
	if (validateCanonicalManifest) {
		const validatePluginManifest = await canonicalManifestValidator();
		const validation = validatePluginManifest(manifest["rimecut-plugin"]);
		if (!validation.valid) {
			throw new Error(
				`${manifestPath}: invalid rimecut-plugin manifest: ${validation.errors.join("; ")}`,
			);
		}
	}

	const id = requirePluginId(manifest, manifestPath);
	if (expectedId !== undefined && id !== expectedId) {
		throw new Error(`external plugin stage id mismatch: ${expectedId}`);
	}
	const supportedPlatforms = manifest?.["rimecut-plugin"]?.platforms;
	if (
		Array.isArray(supportedPlatforms) &&
		!supportedPlatforms.includes(platform)
	) {
		return null;
	}
	const mainPath =
		manifest.main === undefined
			? null
			: requireRelativeMain(manifest, sourceDirectory, manifestPath);
	const nativePath = resolveNativeArtifact(
		manifest,
		sourceDirectory,
		manifestPath,
		platform,
	);
	const nativeRuntimePaths = resolveNativeRuntimeArtifacts(
		manifest,
		sourceDirectory,
		manifestPath,
		platform,
	);
	const wasmPaths = resolveWasmArtifacts(
		manifest,
		sourceDirectory,
		manifestPath,
	);
	const assetPaths = resolveAssetArtifacts(
		manifest,
		sourceDirectory,
		manifestPath,
	);
	assertPlatformArtifacts(
		platform,
		[nativePath, ...nativeRuntimePaths, ...wasmPaths].filter(Boolean),
	);
	if (!mainPath && !nativePath) {
		throw new Error(
			`${manifestPath}: plugin must define main or rimecut-native`,
		);
	}
	for (const [kind, artifactPath] of [
		["entry", mainPath],
		["native library", nativePath],
		...nativeRuntimePaths.map((runtimePath) => [
			"native runtime library",
			runtimePath,
		]),
		...wasmPaths.map((wasmPath) => ["WASM binary", wasmPath]),
		...assetPaths.map((assetPath) => ["asset", assetPath]),
	]) {
		if (!artifactPath) continue;
		let artifactStats;
		try {
			artifactStats = await stat(artifactPath);
		} catch (error) {
			throw new Error(`Plugin ${id} ${kind} does not exist: ${artifactPath}`, {
				cause: error,
			});
		}
		if (!artifactStats.isFile()) {
			throw new Error(`Plugin ${id} ${kind} is not a file: ${artifactPath}`);
		}
	}

	const scriptPaths = mainPath
		? await collectStagedScriptGraph({
				mainPath,
				pluginDirectory: sourceDirectory,
				pluginId: id,
				readSource: (modulePath) => readFile(modulePath, "utf8"),
			})
		: [];

	return {
		id,
		mainPath,
		manifestPath,
		nativeExcluded:
			manifest["rimecut-native"] !== undefined && nativePath === null,
		nativePath,
		nativeRuntimePaths,
		scriptPaths,
		sourceDirectory,
		wasmPaths,
		assetPaths,
	};
}
async function copyPluginArtifacts(plugin, stageDirectory) {
	const destination = path.join(stageDirectory, plugin.id);
	await mkdir(destination, { recursive: true });
	await cp(plugin.manifestPath, path.join(destination, "package.json"));
	const scriptPaths = new Set(plugin.scriptPaths);
	for (const artifactPath of new Set([
		plugin.mainPath,
		...plugin.scriptPaths,
		...plugin.wasmPaths,
		plugin.nativePath,
		...plugin.nativeRuntimePaths,
		...plugin.assetPaths,
	])) {
		if (!artifactPath) continue;
		const relativeArtifact = path.relative(
			plugin.sourceDirectory,
			artifactPath,
		);
		const destinationArtifact = path.join(destination, relativeArtifact);
		await mkdir(path.dirname(destinationArtifact), { recursive: true });
		await cp(
			artifactPath,
			destinationArtifact,
			scriptPaths.has(artifactPath) ? { dereference: true } : undefined,
		);
	}
}

export async function stagePlugins({
	repositoryDirectory = repositoryRoot,
	stageDirectory = path.join(repositoryDirectory, DEFAULT_STAGE_DIRECTORY),
	pluginDirectories = [],
	log = console.log,
	platform = targetPlatform(),
} = {}) {
	await rm(stageDirectory, { recursive: true, force: true });
	await mkdir(stageDirectory, { recursive: true });
	const externalDirectory = process.env.RIMECUT_PLUGIN_STAGE_DIR
		? path.resolve(process.env.RIMECUT_PLUGIN_STAGE_DIR)
		: null;
	if (externalDirectory) {
		const relativeStage = path.relative(repositoryDirectory, externalDirectory);
		if (
			!path.isAbsolute(externalDirectory) ||
			relativeStage === "" ||
			(!relativeStage.startsWith(".." + path.sep) && relativeStage !== "..")
		) {
			throw new Error(
				"RIMECUT_PLUGIN_STAGE_DIR must be an absolute external directory",
			);
		}
		const manifestEntries = await readdir(externalDirectory, {
			withFileTypes: true,
		});
		const externalPlugins = [];
		for (const entry of manifestEntries) {
			if (!entry.isDirectory()) {
				throw new Error(
					`external plugin stage contains a non-directory entry: ${entry.name}`,
				);
			}
			const plugin = await loadPlugin(externalDirectory, entry.name, {
				expectedId: entry.name,
				validateCanonicalManifest: true,
				platform,
			});
			if (!plugin) continue;
			externalPlugins.push(plugin);
		}
		const seenIds = new Set();
		for (const plugin of externalPlugins) {
			if (seenIds.has(plugin.id)) {
				throw new Error(`Duplicate rimecut-plugin.id: ${plugin.id}`);
			}
			seenIds.add(plugin.id);
			await copyPluginArtifacts(plugin, stageDirectory);
		}
		log(`[stage-plugins] copied external stage ${externalDirectory}`);
		return [];
	}

	const plugins = [];
	for (const pluginDirectory of [...pluginDirectories].sort()) {
		const plugin = await loadPlugin(repositoryDirectory, pluginDirectory, {
			platform,
		});
		if (plugin) plugins.push(plugin);
	}
	plugins.sort((left, right) =>
		left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
	);

	const seenIds = new Set();
	for (const plugin of plugins) {
		if (seenIds.has(plugin.id)) {
			throw new Error(`Duplicate rimecut-plugin.id: ${plugin.id}`);
		}
		seenIds.add(plugin.id);
	}

	for (const plugin of plugins) {
		await copyPluginArtifacts(plugin, stageDirectory);
		log(
			`[stage-plugins] staged ${plugin.id}${plugin.nativePath ? " with native" : ""}`,
		);
	}

	return plugins.map(({ id }) => id);
}

async function runCli() {
	const arguments_ = process.argv.slice(2);
	if (arguments_.length > 0) {
		throw new Error(`Unknown argument: ${arguments_[0]}`);
	}
	await stagePlugins();
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
	runCli().catch((error) => {
		console.error(`[stage-plugins] ${error.message}`);
		process.exitCode = 1;
	});
}
