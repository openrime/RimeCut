import {
	type CapabilityDeclaration,
	parseCapabilityId,
	validateCapabilityId,
} from "./capability";

export const PLUGIN_API_VERSION = "0.5.0";

export const RIMECUT_PLATFORMS = [
	"web",
	"macos",
	"windows",
	"linux",
	"ios",
	"android",
] as const;

export type RimeCutPlatform = (typeof RIMECUT_PLATFORMS)[number];
export type PluginType = "content" | "pipeline" | "composite";

export interface PluginWasmResource {
	readonly id: string;
	readonly binary: string;
	readonly simd?: boolean;
}

export interface PluginManifest {
	readonly id: string;
	readonly type: PluginType;
	readonly apiVersion: string;
	/** Audited activation opt-in. Omission preserves the full startup barrier. */
	readonly activation?: "empty-project-background" | "after-editor-ready";
	readonly platforms?: readonly RimeCutPlatform[];
	readonly requires?: readonly string[];
	/**
	 * Capability ids this plugin needs to be present at load time. The loader
	 * refuses to activate a plugin whose required capabilities are not covered
	 * by any registered provider in the current session (docs §5.1).
	 *
	 * @since @rimecut/api@0.3.1
	 */
	readonly requiresCapabilities?: readonly string[];
	/**
	 * Capabilities this plugin package provides. Each entry MUST match a
	 * corresponding runtime `CapabilityProvider` returned by
	 * `RimeCutFeatureModule.getProviders()` with source `manifest`, or the
	 * loader rejects the plugin.
	 */
	readonly provides?: readonly CapabilityDeclaration[];
	readonly wasm?: readonly PluginWasmResource[];
	readonly assets?: readonly string[];
}

export interface ManifestValidationResult {
	readonly valid: boolean;
	readonly errors: readonly string[];
}

const PLUGIN_TYPES: Record<PluginType, true> = {
	content: true,
	pipeline: true,
	composite: true,
};
const PLATFORM_LOOKUP: Record<RimeCutPlatform, true> = {
	web: true,
	macos: true,
	windows: true,
	linux: true,
	ios: true,
	android: true,
};
const ID_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

export function validatePluginManifest(
	value: unknown,
): ManifestValidationResult {
	const errors: string[] = [];
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return { valid: false, errors: ["manifest must be an object"] };
	}
	const manifest = value as Record<string, unknown>;
	if (typeof manifest.id !== "string" || !ID_PATTERN.test(manifest.id)) {
		errors.push("id must be a lowercase, dot-or-dash separated identifier");
	}
	if (
		typeof manifest.type !== "string" ||
		PLUGIN_TYPES[manifest.type as PluginType] !== true
	) {
		errors.push("type must be content, pipeline, or composite");
	}
	if (
		typeof manifest.apiVersion !== "string" ||
		!isCompatibleApiVersion(manifest.apiVersion)
	) {
		errors.push(`apiVersion must be compatible with ${PLUGIN_API_VERSION}`);
	}
	if (
		manifest.activation !== undefined &&
		manifest.activation !== "empty-project-background" &&
		manifest.activation !== "after-editor-ready"
	) {
		errors.push("activation must be a supported deferred activation mode");
	}
	validateStringArray(manifest.platforms, "platforms", errors, PLATFORM_LOOKUP);
	validateStringArray(
		manifest.requires,
		"requires",
		errors,
		undefined,
		ID_PATTERN,
	);
	validateCapabilityIdArray(
		manifest.requiresCapabilities,
		"requiresCapabilities",
		errors,
	);
	validateProvidesArray(manifest.provides, errors);
	validateWasmResources(manifest.wasm, errors);
	validateAssetResources(manifest.assets, errors);
	return { valid: errors.length === 0, errors };
}

function validateCapabilityIdArray(
	value: unknown,
	field: string,
	errors: string[],
): void {
	if (value === undefined) return;
	if (!Array.isArray(value)) {
		errors.push(`${field} must be an array of capability ids`);
		return;
	}
	if (new Set(value).size !== value.length) {
		errors.push(`${field} must not contain duplicates`);
	}
	for (const item of value) {
		validateCapabilityId(item, field, errors);
	}
}

function validateProvidesArray(value: unknown, errors: string[]): void {
	if (value === undefined) return;
	if (!Array.isArray(value)) {
		errors.push("provides must be an array");
		return;
	}
	const seen = new Set<string>();
	for (const entry of value) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			errors.push("provides entries must be objects");
			continue;
		}
		const record = entry as Record<string, unknown>;
		if (typeof record.capability !== "string") {
			errors.push("provides entry capability must be a string");
			continue;
		}
		validateCapabilityId(record.capability, "provides.capability", errors);
		if (parseCapabilityId(record.capability)) {
			if (seen.has(record.capability)) {
				errors.push(`provides capability is duplicated: ${record.capability}`);
			} else {
				seen.add(record.capability);
			}
		}
		if (
			record.priority !== undefined &&
			record.priority !== "primary" &&
			record.priority !== "fallback"
		) {
			errors.push('provides entry priority must be "primary" or "fallback"');
		}
		if (
			record.configSchema !== undefined &&
			(typeof record.configSchema !== "string" ||
				!isSafePluginResourcePath(record.configSchema, ".json"))
		) {
			errors.push("provides entry configSchema must be a relative .json path");
		}
	}
}
function validateWasmResources(value: unknown, errors: string[]): void {
	if (value === undefined) return;
	if (!Array.isArray(value)) {
		errors.push("wasm must be an array");
		return;
	}
	const seen = new Set<string>();
	for (const resource of value) {
		if (!resource || typeof resource !== "object" || Array.isArray(resource)) {
			errors.push("wasm entries must be objects");
			continue;
		}
		const entry = resource as Record<string, unknown>;
		if (typeof entry.id !== "string" || !ID_PATTERN.test(entry.id)) {
			errors.push("wasm entry id must be a valid identifier");
		} else if (seen.has(entry.id)) {
			errors.push(`wasm entry id is duplicated: ${entry.id}`);
		} else {
			seen.add(entry.id);
		}
		if (
			typeof entry.binary !== "string" ||
			!isSafePluginResourcePath(entry.binary, ".wasm")
		) {
			errors.push("wasm entry binary must be a relative .wasm path");
		}
		if (entry.simd !== undefined && typeof entry.simd !== "boolean") {
			errors.push("wasm entry simd must be a boolean");
		}
	}
}

function validateAssetResources(value: unknown, errors: string[]): void {
	if (value === undefined) return;
	if (!Array.isArray(value)) {
		errors.push("assets must be an array");
		return;
	}
	if (new Set(value).size !== value.length) {
		errors.push("assets must not contain duplicates");
	}
	for (const asset of value) {
		if (
			typeof asset !== "string" ||
			asset.length === 0 ||
			!isSafePluginResourcePath(asset, "")
		) {
			errors.push("asset entries must be relative plugin paths");
		}
	}
}

function isSafePluginResourcePath(value: string, suffix: string): boolean {
	if (
		!value.endsWith(suffix) ||
		value.startsWith("/") ||
		value.startsWith("\\")
	) {
		return false;
	}
	return !value.split(/[\\/]/).some((part) => part === "..");
}

export function isCompatibleApiVersion(required: string): boolean {
	const normalized = required.trim();
	const candidate = parseVersion(normalized.replace(/^[~^]/, ""));
	if (!candidate || candidate.major !== 0 || candidate.minor !== 5)
		return false;
	const host = parseVersion(PLUGIN_API_VERSION);
	if (!host) return false;
	if (normalized.startsWith("^") || normalized.startsWith("~")) {
		return compareVersion(host, candidate) >= 0;
	}
	return compareVersion(host, candidate) === 0;
}

function validateStringArray(
	value: unknown,
	name: string,
	errors: string[],
	allowed?: Readonly<Record<string, true>>,
	pattern?: RegExp,
): void {
	if (value === undefined) return;
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		errors.push(`${name} must be an array of strings`);
		return;
	}
	if (new Set(value).size !== value.length) {
		errors.push(`${name} must not contain duplicates`);
	}
	if (allowed) {
		for (const item of value) {
			if (allowed[item] !== true)
				errors.push(`${name} contains unsupported value: ${item}`);
		}
	}
	if (pattern) {
		for (const item of value) {
			if (!pattern.test(item))
				errors.push(`${name} contains invalid identifier: ${item}`);
		}
	}
}

function parseVersion(
	value: string,
): { major: number; minor: number; patch: number } | null {
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
	if (!match) return null;
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3]),
	};
}

function compareVersion(
	left: { major: number; minor: number; patch: number },
	right: { major: number; minor: number; patch: number },
): number {
	return (
		left.major - right.major ||
		left.minor - right.minor ||
		left.patch - right.patch
	);
}

export const pluginManifestSchema = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	$id: "https://rimecut.com/schemas/plugin-manifest-v5.json",
	type: "object",
	additionalProperties: false,
	required: ["id", "type", "apiVersion"],
	properties: {
		id: { type: "string", pattern: "^[a-z0-9]+(?:[.-][a-z0-9]+)*$" },
		type: { enum: ["content", "pipeline", "composite"] },
		apiVersion: { type: "string" },
		activation: { enum: ["empty-project-background", "after-editor-ready"] },
		platforms: {
			type: "array",
			uniqueItems: true,
			items: { enum: RIMECUT_PLATFORMS },
		},
		requires: {
			type: "array",
			uniqueItems: true,
			items: { type: "string", pattern: "^[a-z0-9]+(?:[.-][a-z0-9]+)*$" },
		},
		requiresCapabilities: {
			type: "array",
			uniqueItems: true,
			items: {
				type: "string",
				pattern:
					"^[a-z0-9]+(?:-[a-z0-9]+)*(?:\\.[a-z0-9]+(?:-[a-z0-9]+)*){2,}/v[1-9][0-9]*$",
			},
		},
		provides: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["capability"],
				properties: {
					capability: {
						type: "string",
						pattern:
							"^[a-z0-9]+(?:-[a-z0-9]+)*(?:\\.[a-z0-9]+(?:-[a-z0-9]+)*){2,}/v[1-9][0-9]*$",
					},
					priority: { enum: ["primary", "fallback"] },
					configSchema: {
						type: "string",
						pattern:
							"^(?![\\\\/])(?!.*(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$)).+\\.json$",
					},
				},
			},
		},
		wasm: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["id", "binary"],
				properties: {
					id: {
						type: "string",
						pattern: "^[a-z0-9]+(?:[.-][a-z0-9]+)*$",
					},
					binary: {
						type: "string",
						pattern:
							"^(?![\\\\/])(?!.*(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$)).+\\.wasm$",
					},
					simd: { type: "boolean" },
				},
			},
		},
		assets: {
			type: "array",
			uniqueItems: true,
			items: {
				type: "string",
				pattern: "^(?![\\\\/])(?!.*(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$)).+$",
			},
		},
	},
} as const;
