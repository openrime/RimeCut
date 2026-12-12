import { parse } from "acorn";

const VALID_EXPORT_NAME = /^[$A-Z_a-z][$\w]*$/;
const JS_MODULE_EXTENSIONS: Readonly<Record<string, true>> = {
	".js": true,
	".mjs": true,
};
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const runtimeModuleUrls = new Map<
	string,
	{ readonly url: string; readonly globalKey: string }
>();
const stagedModuleUrls = new Set<string>();
const stagedModuleGraphs = new Map<string, readonly string[]>();
let nextRuntimeModuleId = 0;
let cleanupRegistered = false;

export interface StagedModuleLimits {
	/** Maximum number of JavaScript modules in one plugin graph. */
	readonly maxModuleCount: number;
	/** Maximum UTF-8 source bytes for one module (matches the native 16 MiB entry cap). */
	readonly maxModuleBytes: number;
	/** Maximum UTF-8 source bytes for the whole graph. */
	readonly maxTotalBytes: number;
	/** Maximum relative-import nesting depth. */
	readonly maxDepth: number;
}

export const DEFAULT_STAGED_MODULE_LIMITS: StagedModuleLimits = Object.freeze({
	maxDepth: 64,
	maxModuleBytes: 16 * 1024 * 1024,
	maxModuleCount: 256,
	maxTotalBytes: 64 * 1024 * 1024,
});

export type HostRuntimeModules = Readonly<Record<string, object>>;

export interface StagedModuleGraphOptions {
	readonly rootPath: string;
	readonly entryPath: string;
	readonly entrySource: string;
	readonly modules: HostRuntimeModules;
	readonly loadSource: (relativePath: string) => Promise<string>;
	/** Original file URL used to rewrite `import.meta.url` asset lookups. */
	readonly resolveAssetUrl: (relativePath: string) => string;
	readonly limits?: Partial<StagedModuleLimits>;
}

interface ModuleReference {
	readonly dynamic: boolean;
	readonly end: number;
	readonly specifier: string;
	readonly start: number;
}

interface AssetUrlReference {
	readonly end: number;
	readonly specifier: string;
	readonly start: number;
}

interface ModuleSyntax {
	readonly assetUrls: readonly AssetUrlReference[];
	readonly importMetaUrls: readonly {
		readonly end: number;
		readonly start: number;
	}[];
	readonly references: readonly ModuleReference[];
}

interface SourceEdit {
	readonly end: number;
	readonly start: number;
	readonly text: string;
}

/**
 * Rewrites an entire staged plugin graph into blob module URLs. Static imports
 * and literal dynamic imports are discovered recursively so split plugin builds
 * keep their relative layout, shared singleton state, and lazy import lifetime.
 */
export async function createStagedModuleGraphUrl(
	options: StagedModuleGraphOptions,
): Promise<string> {
	const entryRelative = pluginEntryRelativePath(
		options.rootPath,
		options.entryPath,
	);
	const limits = { ...DEFAULT_STAGED_MODULE_LIMITS, ...options.limits };
	const stack: string[] = [];
	const moduleUrls = new Map<string, string>();
	const createdUrls: string[] = [];
	let moduleCount = 0;
	let totalBytes = 0;

	const buildModule = async (relativePath: string): Promise<string> => {
		const cached = moduleUrls.get(relativePath);
		if (cached) return cached;

		const cycleStart = stack.indexOf(relativePath);
		if (cycleStart !== -1) {
			const cycle = [...stack.slice(cycleStart), relativePath];
			throw new Error(
				`Staged plugin has a circular module graph: ${cycle.join(" -> ")}`,
			);
		}
		if (stack.length >= limits.maxDepth) {
			throw new Error(
				`Staged plugin module graph exceeds the maximum depth of ${limits.maxDepth} at ${relativePath}`,
			);
		}
		if (moduleCount >= limits.maxModuleCount) {
			throw new Error(
				`Staged plugin module graph exceeds the maximum of ${limits.maxModuleCount} modules at ${relativePath}`,
			);
		}
		moduleCount += 1;

		stack.push(relativePath);
		try {
			const source =
				relativePath === entryRelative
					? options.entrySource
					: await readStagedSource(options, relativePath);
			const sourceBytes = new TextEncoder().encode(source).byteLength;
			if (sourceBytes > limits.maxModuleBytes) {
				throw new Error(
					`Staged plugin module ${relativePath} is ${sourceBytes} bytes; the per-module limit is ${limits.maxModuleBytes}`,
				);
			}
			totalBytes += sourceBytes;
			if (totalBytes > limits.maxTotalBytes) {
				throw new Error(
					`Staged plugin module graph exceeds the total source limit of ${limits.maxTotalBytes} bytes`,
				);
			}
			const syntax = collectModuleSyntax(
				source,
				`Staged plugin module ${relativePath}`,
			);
			const resolutions = new Map<string, string>();
			for (const reference of syntax.references) {
				const { specifier } = reference;
				if (isRelativeSpecifier(specifier)) {
					const childRelative = resolveRelativeModulePath({
						importer: relativePath,
						specifier,
					});
					resolutions.set(specifier, await buildModule(childRelative));
					continue;
				}
				if (isBareSpecifier(specifier)) {
					const namespace = options.modules[specifier];
					if (!namespace) {
						throw new Error(
							`Unknown bare module "${specifier}" imported by ${relativePath}; add it to HOST_RUNTIME_MODULES or use a relative path`,
						);
					}
					resolutions.set(specifier, getRuntimeModuleUrl(specifier, namespace));
					continue;
				}
				throw new Error(
					`Invalid module specifier "${specifier}" imported by ${relativePath}; staged plugins may import relative JavaScript modules or bare host modules only`,
				);
			}

			const edits: SourceEdit[] = [];
			for (const reference of syntax.references) {
				const replacement = resolutions.get(reference.specifier);
				if (replacement === undefined) {
					throw new Error(
						`Module specifier "${reference.specifier}" was not resolved in ${relativePath}`,
					);
				}
				edits.push({
					end: reference.end,
					start: reference.start,
					text: quoteModuleSpecifier(source, reference.start, replacement),
				});
			}
			const originalUrl = options.resolveAssetUrl(relativePath);
			for (const importMeta of syntax.importMetaUrls) {
				edits.push({
					end: importMeta.end,
					start: importMeta.start,
					text: JSON.stringify(originalUrl),
				});
			}
			for (const asset of syntax.assetUrls) {
				const replacement = resolveAssetReferenceUrl({
					importer: relativePath,
					resolveAssetUrl: options.resolveAssetUrl,
					specifier: asset.specifier,
				});
				if (replacement === null) continue;
				edits.push({
					end: asset.end,
					start: asset.start,
					text: quoteModuleSpecifier(source, asset.start, replacement),
				});
			}

			const rewritten = applySourceEdits(source, edits);
			const url = URL.createObjectURL(
				new Blob([rewritten], { type: "text/javascript" }),
			);
			moduleUrls.set(relativePath, url);
			stagedModuleUrls.add(url);
			createdUrls.push(url);
			return url;
		} finally {
			stack.pop();
		}
	};

	registerCleanup();
	try {
		const entryUrl = await buildModule(entryRelative);
		stagedModuleGraphs.set(entryUrl, createdUrls);
		return entryUrl;
	} catch (error) {
		for (const url of createdUrls) {
			URL.revokeObjectURL(url);
			stagedModuleUrls.delete(url);
		}
		throw error;
	}
}

export function releaseStagedModuleGraph(entryUrl: string): void {
	const urls = stagedModuleGraphs.get(entryUrl);
	if (!urls) return;
	for (const url of urls) {
		URL.revokeObjectURL(url);
		stagedModuleUrls.delete(url);
	}
	stagedModuleGraphs.delete(entryUrl);
}

export function releaseStagedModuleGraphs(): void {
	for (const url of stagedModuleUrls) {
		URL.revokeObjectURL(url);
	}
	stagedModuleUrls.clear();
	stagedModuleGraphs.clear();
}

export function releaseHostRuntimeModules(): void {
	for (const { url, globalKey } of runtimeModuleUrls.values()) {
		URL.revokeObjectURL(url);
		Reflect.deleteProperty(globalThis, globalKey);
	}
	runtimeModuleUrls.clear();
}

function collectModuleSyntax(source: string, label: string): ModuleSyntax {
	let program: unknown;
	try {
		program = parse(source, {
			allowHashBang: true,
			ecmaVersion: "latest",
			sourceType: "module",
		});
	} catch (error) {
		throw new Error(
			`${label} cannot be parsed: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}

	const references: ModuleReference[] = [];
	const assetUrls: AssetUrlReference[] = [];
	const importMetaUrls: { end: number; start: number }[] = [];
	const recordSource = (
		node: Record<string, unknown> | null | undefined,
		dynamic: boolean,
	): void => {
		if (
			node?.type !== "Literal" ||
			typeof node.value !== "string" ||
			typeof node.start !== "number" ||
			typeof node.end !== "number"
		) {
			throw new Error(
				`${label} has a dynamic import without a literal specifier; staged plugin graphs must be statically discoverable`,
			);
		}
		references.push({
			dynamic,
			end: node.end,
			specifier: node.value,
			start: node.start,
		});
	};
	const visit = (value: unknown): void => {
		if (!value || typeof value !== "object") return;
		if (Array.isArray(value)) {
			for (const child of value) visit(child);
			return;
		}
		const node = value as Record<string, unknown>;
		switch (node.type) {
			case "ImportDeclaration":
			case "ExportAllDeclaration":
				recordSource(node.source as Record<string, unknown> | null, false);
				break;
			case "ExportNamedDeclaration":
				if (node.source) {
					recordSource(node.source as Record<string, unknown>, false);
				}
				break;
			case "ImportExpression":
				recordSource(node.source as Record<string, unknown> | null, true);
				break;
			case "NewExpression": {
				const arguments_ = node.arguments;
				if (
					isUrlConstructor(
						node.callee as Record<string, unknown> | undefined,
					) &&
					Array.isArray(arguments_) &&
					arguments_.length >= 2 &&
					isImportMetaUrl(arguments_[1] as Record<string, unknown>)
				) {
					const asset = assetUrlSpecifier(
						arguments_[0] as Record<string, unknown> | undefined,
					);
					if (!asset) {
						throw new Error(
							`${label} has new URL(..., import.meta.url) with a nonliteral asset path; staged plugin assets must use a literal relative path`,
						);
					}
					assetUrls.push(asset);
				}
				break;
			}
			case "MemberExpression":
				if (isImportMetaUrl(node)) {
					importMetaUrls.push({
						end: node.end as number,
						start: node.start as number,
					});
				}
				break;
			default:
				break;
		}
		for (const [key, child] of Object.entries(node)) {
			if (key === "type" || key === "start" || key === "end") continue;
			if (child && typeof child === "object") visit(child);
		}
	};
	visit(program);
	return { assetUrls, importMetaUrls, references };
}

function isUrlConstructor(
	node: Record<string, unknown> | null | undefined,
): boolean {
	return node?.type === "Identifier" && node.name === "URL";
}

function assetUrlSpecifier(
	node: Record<string, unknown> | null | undefined,
): AssetUrlReference | null {
	if (
		node?.type === "Literal" &&
		typeof node.value === "string" &&
		typeof node.start === "number" &&
		typeof node.end === "number"
	) {
		return {
			end: node.end,
			specifier: node.value,
			start: node.start,
		};
	}
	if (
		node?.type === "TemplateLiteral" &&
		Array.isArray(node.expressions) &&
		node.expressions.length === 0 &&
		Array.isArray(node.quasis) &&
		node.quasis.length === 1
	) {
		const quasi = node.quasis[0] as Record<string, unknown> | undefined;
		const cooked = (quasi?.value as { cooked?: unknown } | undefined)?.cooked;
		if (
			typeof cooked === "string" &&
			typeof node.start === "number" &&
			typeof node.end === "number"
		) {
			return {
				end: node.end,
				specifier: cooked,
				start: node.start,
			};
		}
	}
	return null;
}

function isImportMeta(
	node: Record<string, unknown> | null | undefined,
): boolean {
	if (node?.type !== "MetaProperty") return false;
	const meta = node.meta as Record<string, unknown> | undefined;
	const property = node.property as Record<string, unknown> | undefined;
	return meta?.name === "import" && property?.name === "meta";
}

function isImportMetaUrl(node: Record<string, unknown>): boolean {
	if (!isImportMeta(node.object as Record<string, unknown> | undefined)) {
		return false;
	}
	const property = node.property as Record<string, unknown> | undefined;
	if (!property) return false;
	if (!node.computed) {
		return property.type === "Identifier" && property.name === "url";
	}
	return property.type === "Literal" && property.value === "url";
}

function quoteModuleSpecifier(
	source: string,
	start: number,
	specifier: string,
): string {
	if (source[start] !== "'") return JSON.stringify(specifier);
	return `'${specifier.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

function applySourceEdits(
	source: string,
	edits: readonly SourceEdit[],
): string {
	if (edits.length === 0) return source;
	let rewritten = source;
	const ordered = [...edits].sort((left, right) => right.start - left.start);
	for (const edit of ordered) {
		if (
			edit.start < 0 ||
			edit.end < edit.start ||
			edit.end > rewritten.length
		) {
			throw new Error("Invalid staged module source edit range");
		}
		rewritten =
			rewritten.slice(0, edit.start) + edit.text + rewritten.slice(edit.end);
	}
	return rewritten;
}

function isRelativeSpecifier(specifier: string): boolean {
	return (
		specifier === "." ||
		specifier === ".." ||
		specifier.startsWith("./") ||
		specifier.startsWith("../")
	);
}

function isBareSpecifier(specifier: string): boolean {
	return (
		!isRelativeSpecifier(specifier) &&
		!specifier.startsWith("/") &&
		!URL_SCHEME.test(specifier)
	);
}

export function pluginEntryRelativePath(
	rootPath: string,
	entryPath: string,
): string {
	return pluginRelativePath(normalizePluginRoot(rootPath), entryPath);
}

function normalizePluginRoot(rootPath: string): string {
	const normalized = rootPath.replaceAll("\\", "/").replace(/\/+$/, "");
	if (!normalized) {
		throw new Error("Staged plugin root path is empty");
	}
	return normalized;
}

function pluginRelativePath(pluginRoot: string, filePath: string): string {
	const normalizedPath = filePath.replaceAll("\\", "/");
	if (!normalizedPath.startsWith(`${pluginRoot}/`)) {
		throw new Error(
			`Staged plugin entry ${filePath} is outside plugin root ${pluginRoot}`,
		);
	}
	const relativePath = normalizedPath.slice(pluginRoot.length + 1);
	if (
		!relativePath ||
		relativePath
			.split("/")
			.some((part) => part === "" || part === "." || part === "..")
	) {
		throw new Error(
			`Staged plugin entry ${filePath} is not a safe path inside plugin root ${pluginRoot}`,
		);
	}
	return relativePath;
}

function resolveRelativeModulePath({
	importer,
	specifier,
}: {
	readonly importer: string;
	readonly specifier: string;
}): string {
	if (specifier.includes("?") || specifier.includes("#")) {
		throw new Error(
			`Relative module specifier "${specifier}" imported by ${importer} must not contain a query or fragment`,
		);
	}
	const relativePath = resolveRelativePluginPath({
		importer,
		kind: "Relative module",
		specifier,
	});
	const extension = relativePath
		.slice(relativePath.lastIndexOf("."))
		.toLowerCase();
	if (JS_MODULE_EXTENSIONS[extension] !== true) {
		throw new Error(
			`Relative module "${specifier}" imported by ${importer} must be a .js or .mjs file`,
		);
	}
	return relativePath;
}

function resolveRelativePluginPath({
	importer,
	kind,
	specifier,
}: {
	readonly importer: string;
	readonly kind: string;
	readonly specifier: string;
}): string {
	if (specifier.includes("\\")) {
		throw new Error(
			`${kind} specifier "${specifier}" imported by ${importer} must use forward slashes`,
		);
	}
	const segments = importer.split("/");
	segments.pop();
	for (const rawSegment of specifier.split("/")) {
		if (rawSegment === "" || rawSegment === ".") continue;
		let segment: string;
		try {
			segment = decodeURIComponent(rawSegment);
		} catch (error) {
			throw new Error(
				`${kind} specifier "${specifier}" imported by ${importer} has invalid percent encoding`,
				{ cause: error },
			);
		}
		if (segment === "..") {
			if (segments.length === 0) {
				throw new Error(
					`${kind} "${specifier}" imported by ${importer} escapes the plugin root`,
				);
			}
			segments.pop();
			continue;
		}
		if (
			segment === "" ||
			segment === "." ||
			segment.includes("/") ||
			segment.includes("\\")
		) {
			throw new Error(
				`${kind} specifier "${specifier}" imported by ${importer} is not a safe plugin path`,
			);
		}
		segments.push(segment);
	}
	if (segments.length === 0) {
		throw new Error(
			`${kind} "${specifier}" imported by ${importer} escapes the plugin root`,
		);
	}
	return segments.join("/");
}

function resolveAssetReferenceUrl({
	importer,
	resolveAssetUrl,
	specifier,
}: {
	readonly importer: string;
	readonly resolveAssetUrl: (relativePath: string) => string;
	readonly specifier: string;
}): string | null {
	if (specifier.startsWith("/")) {
		throw new Error(
			`Absolute asset URL "${specifier}" imported by ${importer} is not supported; use a plugin-relative path`,
		);
	}
	if (URL_SCHEME.test(specifier)) return null;
	const queryIndex = specifier.indexOf("?");
	const hashIndex = specifier.indexOf("#");
	const suffixIndex =
		queryIndex === -1
			? hashIndex
			: hashIndex === -1
				? queryIndex
				: Math.min(queryIndex, hashIndex);
	const pathSpecifier =
		suffixIndex === -1 ? specifier : specifier.slice(0, suffixIndex);
	const suffix = suffixIndex === -1 ? "" : specifier.slice(suffixIndex);
	if (pathSpecifier === "") return null;
	if (pathSpecifier === "." || pathSpecifier === "..") {
		throw new Error(
			`Asset URL "${specifier}" imported by ${importer} must reference a file`,
		);
	}
	if (pathSpecifier.endsWith("/")) {
		throw new Error(
			`Asset URL "${specifier}" imported by ${importer} must reference a file`,
		);
	}
	const relativePath = resolveRelativePluginPath({
		importer,
		kind: "Relative asset",
		specifier: pathSpecifier,
	});
	return `${resolveAssetUrl(relativePath)}${suffix}`;
}

async function readStagedSource(
	options: StagedModuleGraphOptions,
	relativePath: string,
): Promise<string> {
	try {
		return await options.loadSource(relativePath);
	} catch (error) {
		throw new Error(
			`Staged plugin module ${relativePath} could not be read: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}

function getRuntimeModuleUrl(
	specifier: string,
	moduleNamespace: object,
): string {
	const existing = runtimeModuleUrls.get(specifier);
	if (existing) return existing.url;

	const globalKey = `__rimecutPluginRuntimeModule${nextRuntimeModuleId++}`;
	Object.defineProperty(globalThis, globalKey, {
		configurable: true,
		value: moduleNamespace,
	});
	const globalAccess = `globalThis[${JSON.stringify(globalKey)}]`;
	const exports = Object.keys(moduleNamespace)
		.filter((name) => name !== "default" && VALID_EXPORT_NAME.test(name))
		.sort()
		.map(
			(name) =>
				`export const ${name} = ${globalAccess}[${JSON.stringify(name)}];`,
		);
	if (Object.hasOwn(moduleNamespace, "default")) {
		exports.push(`export default ${globalAccess}.default;`);
	}
	const url = URL.createObjectURL(
		new Blob([exports.join("\n")], { type: "text/javascript" }),
	);
	runtimeModuleUrls.set(specifier, { url, globalKey });
	return url;
}

function registerCleanup(): void {
	if (cleanupRegistered || typeof window === "undefined") return;
	cleanupRegistered = true;
	window.addEventListener(
		"pagehide",
		() => {
			releaseHostRuntimeModules();
			releaseStagedModuleGraphs();
		},
		{ once: true },
	);
}
