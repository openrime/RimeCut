import type { CodecBackendPreference } from "@rimecut/api";
import {
	normalizeProviderDocument,
	normalizeProviderId,
	normalizeProviderSelections,
	parseCapabilityId,
	parseProjectProviderState,
	type ProjectProviderState,
	type ProviderConfig,
	type ProviderLock,
	type RimeCutPlatform,
} from "@rimecut/api/shared";
import type { ProjectDocumentBundle } from "@rimecut/api/headless";

interface ProviderMigrationInput {
	readonly projectSchemaVersion?: unknown;
	readonly providers?: unknown;
	readonly providerConfig?: unknown;
	readonly settings: unknown;
}

const lock = (providerId: string) => ({
	providerId,
	capabilityVersion: "v1" as const,
});

/**
 * Raised when two provider-config keys normalize to the same canonical
 * provider id but carry different opaque data. Callers must not pick one
 * silently: either the project data is corrupt or a manual merge is due.
 */
export class ProviderIdentityMigrationConflictError extends Error {
	constructor(
		readonly path: string,
		readonly legacyKey: string,
		readonly canonicalKey: string,
	) {
		super(
			`Provider identity migration conflict at ${path}: "${legacyKey}" and "${canonicalKey}" contain different data`,
		);
		this.name = "ProviderIdentityMigrationConflictError";
	}
}

/**
 * Reverse-DNS native codec/GPU provider id for the platform, or undefined
 * on platforms without a shipped native provider (web/linux). Codec and
 * GPU locks always pair on the same provider (#16 decision 1.1).
 */
export function nativeCodecProviderId(
	platform: RimeCutPlatform,
): string | undefined {
	return platform === "windows"
		? "org.rimecut.native-windows"
		: platform === "macos" || platform === "ios"
			? "org.rimecut.native-apple"
			: platform === "android"
				? "org.rimecut.native-android"
				: undefined;
}

/**
 * Provider locks projecting a codec backend preference. Native maps to the
 * platform's native provider pair; web/null maps to the public web pair so
 * the cleared state resolves to `DEFAULT_PUBLIC_PROVIDER_SET`.
 */
export function codecPreferenceProviderLocks(
	preference: CodecBackendPreference | null,
	platform: RimeCutPlatform,
	resolvedIds?: {
		readonly providerId?: string;
		readonly gpuProviderId?: string;
	},
): {
	"runtime.media.codec/v1": { providerId: string; capabilityVersion: "v1" };
	"runtime.gpu.device/v1": { providerId: string; capabilityVersion: "v1" };
} {
	if (preference === null || preference === "web") {
		return {
			"runtime.media.codec/v1": lock("org.rimecut.web-codec"),
			"runtime.gpu.device/v1": lock("org.rimecut.web-gpu"),
		};
	}
	if (resolvedIds?.providerId) {
		const codecId = resolvedIds.providerId;
		const gpuId = resolvedIds.gpuProviderId ?? codecId;
		return {
			"runtime.media.codec/v1": lock(codecId),
			"runtime.gpu.device/v1": lock(gpuId),
		};
	}
	if (preference !== "native") {
		return {
			"runtime.media.codec/v1": lock(preference),
			"runtime.gpu.device/v1": lock(preference),
		};
	}
	const native = nativeCodecProviderId(platform);
	const codecId = native ?? "org.rimecut.web-codec";
	const gpuId = native ?? "org.rimecut.web-gpu";
	return {
		"runtime.media.codec/v1": lock(codecId),
		"runtime.gpu.device/v1": lock(gpuId),
	};
}

/**
 * Load-time provider migration: structural upgrade first, identity
 * normalization second.
 *
 * A record that claims the current schema version is validated strictly;
 * structural corruption must fail loudly instead of being rebuilt as if it
 * were a pre-v2 record. Only genuinely older records take the conservative
 * legacy path, which reads authored selections and never invents locks from
 * scene contents or the host platform.
 */
export function migrateProjectProviders({
	projectSchemaVersion,
	providers,
	providerConfig,
	settings,
}: ProviderMigrationInput): ProjectProviderState {
	if (projectSchemaVersion === 2) {
		const current = parseProjectProviderState({
			projectSchemaVersion,
			providers,
			providerConfig,
		});
		if (!current)
			throw new TypeError(
				"Invalid project provider state: projectSchemaVersion 2 requires validated provider locks and provider config",
			);
		return normalizeCurrentProviderState(current);
	}

	return normalizeCurrentProviderState(
		migrateLegacyStructure({ providers, providerConfig, settings }),
	);
}

/**
 * Structural upgrade for pre-v2 records. The only authored selection input
 * with a defined legacy shape is `settings.extensions.providers`; structured
 * fields are accepted when they already validate so an interrupted format
 * write does not silently discard authored locks. Unknown provider ids are
 * preserved verbatim for the runtime resolver to diagnose.
 */
function migrateLegacyStructure({
	providers,
	providerConfig,
	settings,
}: Pick<
	ProviderMigrationInput,
	"providers" | "providerConfig" | "settings"
>): ProjectProviderState {
	const structured = parseProjectProviderState({
		projectSchemaVersion: 2,
		providers: providers ?? {},
		providerConfig: providerConfig ?? {},
	});
	if (!structured) {
		for (const value of [providers, providerConfig]) {
			if (
				value !== null &&
				typeof value === "object" &&
				!Array.isArray(value) &&
				Object.keys(value).length > 0
			) {
				console.warn(
					"[provider-migration] ignoring malformed pre-v2 structured provider fields",
				);
				break;
			}
		}
	}

	const nextProviders: Record<string, ProviderLock> = structured
		? { ...structured.providers }
		: {};
	const extensions =
		settings !== null && typeof settings === "object"
			? (settings as Record<string, unknown>).extensions
			: undefined;
	const legacyProviders =
		extensions !== null && typeof extensions === "object"
			? (extensions as Record<string, unknown>).providers
			: undefined;
	if (
		legacyProviders !== null &&
		typeof legacyProviders === "object" &&
		!Array.isArray(legacyProviders)
	) {
		for (const [capability, providerId] of Object.entries(
			legacyProviders as Record<string, unknown>,
		)) {
			if (!parseCapabilityId(capability)) continue;
			if (typeof providerId !== "string" || providerId.length === 0) continue;
			if (capability in nextProviders) continue;
			nextProviders[capability] = lock(providerId);
		}
	}

	return {
		projectSchemaVersion: 2,
		providers: nextProviders,
		providerConfig: structured?.providerConfig ?? {},
	};
}

function normalizeCurrentProviderState(
	current: ProjectProviderState,
): ProjectProviderState {
	const providers = normalizeProviderSelections(current.providers);
	const providerConfig = normalizeProviderConfigKeys(current.providerConfig);
	return providers === current.providers &&
		providerConfig === current.providerConfig
		? current
		: { projectSchemaVersion: 2, providers, providerConfig };
}

/**
 * `providerConfig` is keyed by provider id, so identity migration renames
 * keys. Equal payloads deduplicate onto the canonical key; different
 * payloads report both sources instead of choosing one.
 */
export function normalizeProviderConfigKeys(
	providerConfig: Readonly<Record<string, ProviderConfig>>,
): Readonly<Record<string, ProviderConfig>> {
	const sources = new Map<
		string,
		{ key: string; value: ProviderConfig | undefined }
	>();
	let next: Record<string, ProviderConfig> | undefined;
	for (const [key, value] of Object.entries(providerConfig)) {
		const canonical = normalizeProviderId(key);
		if (canonical !== key) {
			next ??= { ...providerConfig };
			delete next[key];
		}
		const existing = sources.get(canonical);
		if (existing) {
			if (
				JSON.stringify(sortJsonKeys(existing.value)) !==
				JSON.stringify(sortJsonKeys(value))
			)
				throw new ProviderIdentityMigrationConflictError(
					"providerConfig",
					existing.key === canonical ? key : existing.key,
					canonical,
				);
			continue;
		}
		sources.set(canonical, { key, value });
		if (canonical !== key) {
			next ??= { ...providerConfig };
			next[canonical] = value;
		}
	}
	return next ?? providerConfig;
}

/**
 * Project canonical bundle selections onto the legacy capability → lock
 * projection. Identity fields are normalized; configuration stays in the
 * canonical document and is never flattened into `providerConfig`.
 */
export function projectProviderLocks<
	T extends {
		readonly providerId: string;
		readonly capabilityVersion?: unknown;
	},
>(
	providers: Readonly<Record<string, T>>,
): Readonly<Record<string, ProviderLock>> {
	const normalized = normalizeProviderSelections(providers);
	const locks: Record<string, ProviderLock> = {};
	for (const [capability, selection] of Object.entries(normalized)) {
		if (!parseCapabilityId(capability)) {
			console.warn(
				`[provider-migration] ignoring provider selection with invalid capability id: ${capability}`,
			);
			continue;
		}
		const capabilityVersion = selection.capabilityVersion;
		if (
			typeof capabilityVersion !== "string" ||
			!/^v[1-9][0-9]*$/.test(capabilityVersion)
		) {
			console.warn(
				`[provider-migration] ignoring provider selection with invalid capability version for ${capability}`,
			);
			continue;
		}
		locks[capability] = {
			providerId: selection.providerId,
			capabilityVersion: capabilityVersion as ProviderLock["capabilityVersion"],
		};
	}
	return locks;
}

/** Validate and normalize a stored canonical checkpoint without editing it. */
export function normalizeStoredDocumentBundle(
	bundle: ProjectDocumentBundle,
	projectId: string,
): ProjectDocumentBundle {
	if (
		bundle.bundleVersion !== 1 ||
		!bundle.document ||
		typeof bundle.document !== "object" ||
		bundle.document.projectId !== projectId
	)
		throw new Error("Invalid canonical project document bundle");
	if (
		!bundle.document.providers ||
		typeof bundle.document.providers !== "object" ||
		Array.isArray(bundle.document.providers)
	)
		throw new Error("Invalid canonical project document bundle providers");
	for (const [capability, selection] of Object.entries(
		bundle.document.providers,
	)) {
		if (
			!selection ||
			typeof selection !== "object" ||
			typeof selection.providerId !== "string" ||
			selection.providerId.length === 0
		)
			throw new Error(
				`Invalid canonical project document bundle provider selection: ${capability}`,
			);
	}
	const document = normalizeProviderDocument(bundle.document);
	return document === bundle.document ? bundle : { bundleVersion: 1, document };
}

/** Deep JSON structural equality with order-insensitive object keys. */
function sortJsonKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortJsonKeys);
	if (value !== null && typeof value === "object") {
		const source = value as Record<string, unknown>;
		return Object.fromEntries(
			Object.keys(source)
				.sort()
				.map((key) => [key, sortJsonKeys(source[key])]),
		);
	}
	return value;
}
