import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(scriptDirectory, "..");
const SOURCE_EXTENSIONS = new Set([
	".c",
	".cc",
	".cpp",
	".h",
	".hpp",
	".js",
	".jsx",
	".mjs",
	".rs",
	".ts",
	".tsx",
]);

const RETIRED_PATHS = [
	"premium/packages/wasm-premium",
	"premium/rust/crates/pano-controlpts",
	"premium/rust/crates/pano-controlpts-renderer",
	"premium/rust/crates/pano-controlpts-tauri",
	"premium/scripts/publish-opensource.mjs",
	"apps/tauri/src-tauri/tauri.windows.conf.json",
	"apps/web/src/services/renderer/adaptive-export-path.ts",
	"apps/web/src/services/renderer/adaptive-export-path.test.ts",
];

const LEGACY_ADAPTIVE_MODULES = [
	"adaptive-stitch-pipeline",
	"panorama-adaptive-stitch-shader",
	"overlap-extract-shader",
	"dis-flow",
	"gpu-laplacian-blend",
];

async function exists(filePath) {
	try {
		await stat(filePath);
		return true;
	} catch {
		return false;
	}
}

async function sourceFiles(root, relativeRoot) {
	const absoluteRoot = path.join(root, relativeRoot);
	if (!(await exists(absoluteRoot))) return [];
	const files = [];
	async function visit(directory) {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const absolutePath = path.join(directory, entry.name);
			if (entry.isDirectory()) {
				if (
					entry.name === "node_modules" ||
					entry.name === "target" ||
					entry.name === "dist" ||
					entry.name === "archive" ||
					entry.name === "__tests__"
				) {
					continue;
				}
				await visit(absolutePath);
				continue;
			}
			if (
				SOURCE_EXTENSIONS.has(path.extname(entry.name)) &&
				!entry.name.includes(".test.") &&
				!entry.name.includes(".spec.")
			) {
				files.push(absolutePath);
			}
		}
	}
	await visit(absoluteRoot);
	return files;
}

async function readJson(filePath) {
	return JSON.parse(await readFile(filePath, "utf8"));
}

function relative(root, filePath) {
	return path.relative(root, filePath).replaceAll(path.sep, "/");
}

export async function checkAdaptivePanoProductionBoundary({
	root = DEFAULT_ROOT,
} = {}) {
	const resolvedRoot = path.resolve(root);
	for (const retiredPath of RETIRED_PATHS) {
		if (await exists(path.join(resolvedRoot, retiredPath))) {
			throw new Error(
				`Retired Adaptive Panorama ownership path exists: ${retiredPath}`,
			);
		}
	}

	const publicRoots = [
		"apps/web/src",
		"apps/tauri/src",
		"apps/tauri/src-tauri/src",
		"packages",
		"rust",
	];
	const publicFiles = (
		await Promise.all(
			publicRoots.map((entry) => sourceFiles(resolvedRoot, entry)),
		)
	).flat();
	const premiumReference =
		/(?:from\s*|import\s*(?:\(|)|require\s*\()\s*["'][^"']*premium(?:\/|\\)|path\s*=\s*["'][^"']*premium(?:\/|\\)/i;
	for (const filePath of publicFiles) {
		if (premiumReference.test(await readFile(filePath, "utf8"))) {
			throw new Error(
				`Public production code references premium: ${relative(resolvedRoot, filePath)}`,
			);
		}
	}

	const manifestCandidates = [
		"Cargo.toml",
		"apps/tauri/src-tauri/Cargo.toml",
		"rust/wasm/Cargo.toml",
	];
	for (const manifest of manifestCandidates) {
		const manifestPath = path.join(resolvedRoot, manifest);
		if (
			(await exists(manifestPath)) &&
			/(?:path|members)\s*=\s*[^\n]*premium(?:\/|\\)/i.test(
				await readFile(manifestPath, "utf8"),
			)
		) {
			throw new Error(`Public Cargo manifest references premium: ${manifest}`);
		}
	}

	const tauriRustFiles = await sourceFiles(
		resolvedRoot,
		"apps/tauri/src-tauri/src",
	);
	const dedicatedTauriCommand =
		/(?:fn|invoke|command|solver)[^\n]{0,80}controlpts|controlpts[^\n]{0,80}(?:fn|invoke|command|solver)/i;
	for (const filePath of tauriRustFiles) {
		if (dedicatedTauriCommand.test(await readFile(filePath, "utf8"))) {
			throw new Error(
				`Dedicated Adaptive Panorama Tauri command found: ${relative(resolvedRoot, filePath)}`,
			);
		}
	}

	const panoramaFiles = await sourceFiles(
		resolvedRoot,
		"packages/plugin-panorama/src",
	);
	const legacyImport = new RegExp(
		`(?:from\\s*|import\\s*\\()\\s*["'][^"']*(?:${LEGACY_ADAPTIVE_MODULES.join("|")}|archive[/\\\\]|adaptive-legacy)`,
		"i",
	);
	for (const filePath of panoramaFiles) {
		if (
			LEGACY_ADAPTIVE_MODULES.includes(
				path.basename(filePath, path.extname(filePath)),
			)
		) {
			continue;
		}
		if (legacyImport.test(await readFile(filePath, "utf8"))) {
			throw new Error(
				`Legacy Adaptive implementation imported by production code: ${relative(resolvedRoot, filePath)}`,
			);
		}
	}

	const panoramaPackagePath = path.join(
		resolvedRoot,
		"packages/plugin-panorama/package.json",
	);
	if (await exists(panoramaPackagePath)) {
		const panoramaPackage = await readJson(panoramaPackagePath);
		if (panoramaPackage.files?.includes("archive")) {
			throw new Error("Panorama package must not publish the Adaptive archive");
		}
		if (
			/archive|adaptive-legacy/i.test(
				JSON.stringify(panoramaPackage.exports ?? {}),
			)
		) {
			throw new Error("Panorama package must not export the Adaptive archive");
		}
	}

	return {
		productionFilesChecked: new Set([
			...publicFiles,
			...tauriRustFiles,
			...panoramaFiles,
		]).size,
	};
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
	const result = await checkAdaptivePanoProductionBoundary();
	console.log(
		`[adaptive_pano-boundary] PASS: ${result.productionFilesChecked} production files checked`,
	);
}
