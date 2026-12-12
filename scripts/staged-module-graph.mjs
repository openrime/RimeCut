import { parse } from "acorn";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";

const SCRIPT_EXTENSIONS = { ".js": true, ".mjs": true };
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export const STAGED_MODULE_LIMITS = Object.freeze({
	maxDepth: 64,
	maxModuleBytes: 16 * 1024 * 1024,
	maxModuleCount: 256,
	maxTotalBytes: 64 * 1024 * 1024,
});

function isRelativeSpecifier(specifier) {
	return (
		specifier === "." ||
		specifier === ".." ||
		specifier.startsWith("./") ||
		specifier.startsWith("../")
	);
}

function collectModuleSpecifiers(source, label) {
	let program;
	try {
		program = parse(source, {
			allowHashBang: true,
			ecmaVersion: "latest",
			sourceType: "module",
		});
	} catch (error) {
		throw new Error(
			`${label}: cannot parse staged plugin module: ${error.message}`,
			{
				cause: error,
			},
		);
	}

	const specifiers = [];
	const record = (node, dynamic) => {
		if (node?.type !== "Literal" || typeof node.value !== "string") {
			throw new Error(
				`${label}: dynamic import must use a literal specifier so the staged graph can be copied`,
			);
		}
		specifiers.push({ dynamic, specifier: node.value });
	};
	const visit = (node) => {
		if (!node || typeof node !== "object") return;
		if (Array.isArray(node)) {
			for (const child of node) visit(child);
			return;
		}
		switch (node.type) {
			case "ImportDeclaration":
			case "ExportAllDeclaration":
				record(node.source, false);
				break;
			case "ExportNamedDeclaration":
				if (node.source) record(node.source, false);
				break;
			case "ImportExpression":
				record(node.source, true);
				break;
			default:
				break;
		}
		for (const key of Object.keys(node)) {
			if (key === "type" || key === "start" || key === "end") continue;
			const value = node[key];
			if (value && typeof value === "object") visit(value);
		}
	};
	visit(program);
	return specifiers;
}

export function resolveStagedModuleSpecifier({
	importerPath,
	pluginDirectory,
	pluginId,
	specifier,
}) {
	const importerRelative = path.relative(pluginDirectory, importerPath);
	const label = `Plugin ${pluginId} module ${importerRelative}`;

	if (specifier.includes("\\")) {
		throw new Error(
			`${label}: module specifier "${specifier}" must use forward slashes`,
		);
	}

	if (isRelativeSpecifier(specifier)) {
		if (specifier.includes("?") || specifier.includes("#")) {
			throw new Error(
				`${label}: relative module specifier "${specifier}" must not contain a query or fragment`,
			);
		}
		const decodedSegments = [];
		for (const rawSegment of specifier.split("/")) {
			let decoded;
			try {
				decoded = decodeURIComponent(rawSegment);
			} catch (error) {
				throw new Error(
					`${label}: relative module specifier "${specifier}" has invalid percent encoding`,
					{ cause: error },
				);
			}
			if (decoded.includes("/") || decoded.includes("\\")) {
				throw new Error(
					`${label}: relative module specifier "${specifier}" is not a safe plugin path`,
				);
			}
			decodedSegments.push(decoded);
		}
		const resolved = path.resolve(
			path.dirname(importerPath),
			decodedSegments.join("/"),
		);
		const relativeToPlugin = path.relative(pluginDirectory, resolved);
		if (
			relativeToPlugin === "" ||
			relativeToPlugin === ".." ||
			relativeToPlugin.startsWith(`..${path.sep}`) ||
			path.isAbsolute(relativeToPlugin)
		) {
			throw new Error(
				`${label}: relative module "${specifier}" escapes the plugin root and cannot be staged`,
			);
		}
		if (SCRIPT_EXTENSIONS[path.extname(resolved).toLowerCase()] !== true) {
			throw new Error(
				`${label}: relative module "${specifier}" must be a .js or .mjs file; declare non-script assets in rimecut-plugin.assets`,
			);
		}
		return resolved;
	}

	if (specifier.startsWith("/") || URL_SCHEME.test(specifier)) {
		throw new Error(
			`${label}: unsupported module specifier "${specifier}"; plugins may import relative JavaScript modules or bare host modules only`,
		);
	}

	// Bare specifiers are host runtime namespaces. The browser bridge validates
	// them against HOST_RUNTIME_MODULES before executing any plugin code.
	return null;
}

export async function collectStagedScriptGraph({
	mainPath,
	pluginDirectory,
	pluginId,
	readSource,
	limits = STAGED_MODULE_LIMITS,
}) {
	const effectiveLimits = { ...STAGED_MODULE_LIMITS, ...limits };
	const graph = new Set();
	const stack = [];
	const canonicalStack = [];
	const canonicalPluginDirectory = await realpath(pluginDirectory);
	let moduleCount = 0;
	let totalBytes = 0;

	async function visit(modulePath) {
		if (graph.has(modulePath)) return;
		const cycleStart = stack.indexOf(modulePath);
		if (cycleStart !== -1) {
			const cycle = [...stack.slice(cycleStart), modulePath].map((entry) =>
				path.relative(pluginDirectory, entry),
			);
			throw new Error(
				`Plugin ${pluginId} has a circular relative module graph: ${cycle.join(" -> ")}`,
			);
		}
		let canonicalModulePath;
		try {
			canonicalModulePath = await realpath(modulePath);
		} catch (error) {
			throw new Error(
				`Plugin ${pluginId} module ${path.relative(pluginDirectory, modulePath)} does not exist or cannot be read`,
				{ cause: error },
			);
		}
		const relativeCanonical = path.relative(
			canonicalPluginDirectory,
			canonicalModulePath,
		);
		if (
			relativeCanonical === "" ||
			relativeCanonical === ".." ||
			relativeCanonical.startsWith(`..${path.sep}`) ||
			path.isAbsolute(relativeCanonical)
		) {
			throw new Error(
				`Plugin ${pluginId} module ${path.relative(pluginDirectory, modulePath)} resolves outside the plugin root through a symbolic link`,
			);
		}
		const canonicalCycleStart = canonicalStack.indexOf(canonicalModulePath);
		if (canonicalCycleStart !== -1) {
			const cycle = [...stack.slice(canonicalCycleStart), modulePath].map(
				(entry) => path.relative(pluginDirectory, entry),
			);
			throw new Error(
				`Plugin ${pluginId} has a circular relative module graph: ${cycle.join(" -> ")}`,
			);
		}
		if (stack.length >= effectiveLimits.maxDepth) {
			throw new Error(
				`Plugin ${pluginId} module graph exceeds the maximum depth of ${effectiveLimits.maxDepth} at ${path.relative(pluginDirectory, modulePath)}`,
			);
		}
		if (moduleCount >= effectiveLimits.maxModuleCount) {
			throw new Error(
				`Plugin ${pluginId} module graph exceeds the maximum of ${effectiveLimits.maxModuleCount} modules at ${path.relative(pluginDirectory, modulePath)}`,
			);
		}
		moduleCount += 1;

		stack.push(modulePath);
		canonicalStack.push(canonicalModulePath);
		try {
			let moduleStats;
			try {
				moduleStats = await stat(modulePath);
			} catch (error) {
				throw new Error(
					`Plugin ${pluginId} module ${path.relative(pluginDirectory, modulePath)} does not exist or cannot be read`,
					{ cause: error },
				);
			}
			if (!moduleStats.isFile()) {
				throw new Error(
					`Plugin ${pluginId} module ${path.relative(pluginDirectory, modulePath)} is not a file`,
				);
			}
			if (moduleStats.size > effectiveLimits.maxModuleBytes) {
				throw new Error(
					`Plugin ${pluginId} module ${path.relative(pluginDirectory, modulePath)} is ${moduleStats.size} bytes; the per-module limit is ${effectiveLimits.maxModuleBytes}`,
				);
			}
			let source;
			try {
				source = await readSource(modulePath);
			} catch (error) {
				throw new Error(
					`Plugin ${pluginId} module ${path.relative(pluginDirectory, modulePath)} does not exist or cannot be read`,
					{ cause: error },
				);
			}
			const sourceBytes = Buffer.byteLength(source, "utf8");
			if (sourceBytes > effectiveLimits.maxModuleBytes) {
				throw new Error(
					`Plugin ${pluginId} module ${path.relative(pluginDirectory, modulePath)} is ${sourceBytes} bytes; the per-module limit is ${effectiveLimits.maxModuleBytes}`,
				);
			}
			totalBytes += sourceBytes;
			if (totalBytes > effectiveLimits.maxTotalBytes) {
				throw new Error(
					`Plugin ${pluginId} module graph exceeds the total source limit of ${effectiveLimits.maxTotalBytes} bytes`,
				);
			}
			const specifiers = collectModuleSpecifiers(
				source,
				`Plugin ${pluginId} module ${path.relative(pluginDirectory, modulePath)}`,
			);
			for (const { specifier } of specifiers) {
				const resolved = resolveStagedModuleSpecifier({
					importerPath: modulePath,
					pluginDirectory,
					pluginId,
					specifier,
				});
				if (resolved) await visit(resolved);
			}
		} finally {
			stack.pop();
			canonicalStack.pop();
		}
		graph.add(modulePath);
	}

	await visit(mainPath);
	return [...graph];
}
