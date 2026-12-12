import { createStagedModuleGraphUrl } from "../../apps/tauri/src/plugins/runtime-module-bridge";

const fixtureBase = new URL("/fixture/", location.origin).href;
const fixtureRoot = "/fixture";
const entryPath = `${fixtureRoot}/dist/index.js`;
const encodedAssetUrl = (relativePath: string) =>
	`${location.origin}/${encodeURIComponent(`${fixtureRoot}/${relativePath}`)}`;
const statusElement = document.querySelector<HTMLPreElement>("#status");
if (!statusElement) throw new Error("fixture status element is missing");
const status = statusElement;
const hostState = { value: 5 };
const hostModules = {
	"fixture-host": {
		hostLabel: "fixture-host",
		readHost: () => hostState.value,
	},
};

async function loadFixture(relativePath: string): Promise<string> {
	const response = await fetch(new URL(relativePath, fixtureBase));
	if (!response.ok) {
		throw new Error(`fixture module ${relativePath}: HTTP ${response.status}`);
	}
	const contentType = response.headers.get("content-type") ?? "";
	if (
		!contentType.includes("javascript") &&
		!contentType.includes("text/plain")
	) {
		throw new Error(
			`fixture module ${relativePath}: unexpected content type ${contentType}`,
		);
	}
	return response.text();
}

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

async function graphUrl(entrySource: string): Promise<string> {
	return createStagedModuleGraphUrl({
		rootPath: fixtureRoot,
		entryPath,
		entrySource,
		modules: hostModules,
		loadSource: loadFixture,
		resolveAssetUrl: encodedAssetUrl,
	});
}

async function run(): Promise<string[]> {
	const entry = await import(
		/* @vite-ignore */ await graphUrl(await loadFixture("dist/index.js"))
	);
	assert(entry.host === "fixture-host", "bare host namespace did not load");
	assert(
		entry.assetUrl === encodedAssetUrl("dist/index.js"),
		"entry import.meta.url was not preserved",
	);
	assert(entry.entryCount() === 0, "entry shared state did not start at zero");
	entry.bump();
	assert(entry.entryCount() === 1, "entry shared state did not mutate");
	assert(entry.viewCount() === 1, "diamond import did not share state");

	const runtime = await entry.loadRuntime();
	assert(runtime.runtimeCount() === 1, "runtime did not observe shared state");
	runtime.bumpFromRuntime();
	assert(entry.entryCount() === 2, "runtime mutation was not visible to entry");
	assert(runtime.hostValue === 5, "runtime host namespace did not load");
	assert(
		runtime.runtimeUrl === encodedAssetUrl("dist/runtime.js"),
		"runtime import.meta.url was not preserved",
	);
	assert(
		(await runtime.readAsset()).ok === true,
		"import.meta.url asset lookup failed",
	);

	await expectFailure(
		graphUrl('import "./chunks/missing.js";\n'),
		/chunks\/missing\.js/,
		"missing child",
	);
	await expectFailure(
		graphUrl('import "../../outside.js";\n'),
		/escapes the plugin root/,
		"escape",
	);
	return [
		"split graph, live shared state, host namespace, lazy import, import.meta.url asset",
	];
}

async function expectFailure(
	promise: Promise<unknown>,
	pattern: RegExp,
	label: string,
): Promise<void> {
	try {
		await promise;
	} catch (error) {
		if (pattern.test(error instanceof Error ? error.message : String(error))) {
			return;
		}
		throw new Error(`${label} failed with the wrong diagnosis: ${error}`);
	}
	throw new Error(`${label} did not fail`);
}

try {
	const checks = await run();
	status.dataset.status = "passed";
	status.textContent = `PASS\n${checks.map((check) => `- ${check}`).join("\n")}`;
	(globalThis as Record<string, unknown>).__stagedEsmFixture = {
		status: "passed",
		checks,
	};
} catch (error) {
	status.dataset.status = "failed";
	status.textContent = `FAIL\n${error instanceof Error ? error.stack : String(error)}`;
	(globalThis as Record<string, unknown>).__stagedEsmFixture = {
		status: "failed",
		error: error instanceof Error ? error.message : String(error),
	};
}
