/**
 * Capability registry — maps capability id → {providerId → CapabilityProvider}.
 * Runtime capability registry for plugin loading and provider selection
 * (docs/rimecut-refactor.md §5.1, §14.1.7). The registry is the runtime
 * anchor for the strict provider and preflight requirement invariants.
 * 1. Rule 2 strict match — when a plugin manifest declares `provides`,
 *    the runtime `getProviders()` entries with `source: "manifest"` MUST
 *    match the manifest 1:1 (same capability set, same providerId per
 *    capability). Legacy-adapter entries are exempt from this check.
 *    Enforced at `register()` — mismatch throws a `CapabilityMatchError`
 *    that the caller (FeatureRegistry) surfaces as a load rejection.
 *
 * 2. requiresCapabilities resolution — the loader preflights the complete
 *    candidate set before any feature `init()`. Missing requirements produce a
 *    structured `CapabilityRequirementError`; rejected providers are removed
 *    transitively until the available capability set is stable.
 */
import type { CapabilityDeclaration, CapabilityProvider } from "@rimecut/api";
import { parseCapabilityId } from "@rimecut/api/plugin";
import { PANORAMA_OUTPUT_CAMERA_CONTRACT } from "@rimecut/panorama-contract";

export class CapabilityMatchError extends Error {
	constructor(
		readonly pluginId: string,
		message: string,
	) {
		super(`[capability] ${pluginId}: ${message}`);
		this.name = "CapabilityMatchError";
	}
}

export type CapabilityPreflightError =
	| CapabilityMatchError
	| CapabilityRequirementError;

export function validateCapabilityProviderMatch(
	pluginId: string,
	provides: readonly CapabilityDeclaration[] | undefined,
	providers: readonly CapabilityProvider[],
): void {
	for (const entry of providers) {
		if (entry.capability === "compute.panorama.stitch/v1") {
			const implementation = entry.implementation as {
				outputCameraContract?: unknown;
			} | null;
			if (
				implementation?.outputCameraContract !== PANORAMA_OUTPUT_CAMERA_CONTRACT
			) {
				throw new CapabilityMatchError(
					pluginId,
					`provider "${entry.providerId}" does not support output camera contract "${PANORAMA_OUTPUT_CAMERA_CONTRACT}"`,
				);
			}
		}
		if (entry.source !== "manifest") {
			throw new CapabilityMatchError(
				pluginId,
				`provider entry has unknown source "${String(entry.source)}"`,
			);
		}
		if (!parseCapabilityId(entry.capability)) {
			throw new CapabilityMatchError(
				pluginId,
				`provider entry declares non-grammar capability "${entry.capability}"`,
			);
		}
	}
	const manifestSet = new Set<string>(
		(provides ?? []).map((entry) => entry.capability),
	);
	const runtimeSet = new Set<string>(
		providers.map((entry) => entry.capability),
	);
	for (const capability of manifestSet) {
		if (!runtimeSet.has(capability)) {
			throw new CapabilityMatchError(
				pluginId,
				`manifest declares provides "${capability}" but getProviders() returned no matching source:"manifest" entry`,
			);
		}
	}
	for (const capability of runtimeSet) {
		if (!manifestSet.has(capability)) {
			throw new CapabilityMatchError(
				pluginId,
				`getProviders() returned source:"manifest" entry for "${capability}" but manifest.provides does not declare it`,
			);
		}
	}
}

export class CapabilityRequirementError extends Error {
	constructor(
		readonly pluginId: string,
		readonly source: string,
		readonly missingCapabilities: readonly string[],
	) {
		super(
			`[capability] ${pluginId}: missing required capabilities: ${missingCapabilities.join(", ")}`,
		);
		this.name = "CapabilityRequirementError";
	}
}

export interface RegisteredCapabilityEntry {
	readonly capability: string;
	readonly providerId: string;
	readonly ownerPluginId: string;
	readonly provider: CapabilityProvider;
}

/**
 * Request to resolve a ProviderSet. `capabilities` is the ordered list of
 * capability ids that must ALL be satisfied for the resolution to succeed
 * without fallback. `preferred` picks a specific providerId per capability
 * (from `session.project.providers` — the project-lock in docs §11).
 * `webWasmFallback` supplies the Web/WASM default stubs the loader keeps
 * warm; a missing entry there is a hard resolve failure.
 */
export interface ProviderSetRequest {
	readonly capabilities: readonly string[];
	readonly preferred?: Readonly<Record<string, string | undefined>>;
	readonly webWasmFallback?: Readonly<
		Record<string, RegisteredCapabilityEntry | undefined>
	>;
}

export type ProviderSetResolution =
	| {
			readonly kind: "resolved";
			readonly selections: ReadonlyMap<string, RegisteredCapabilityEntry>;
	  }
	| {
			readonly kind: "fallback";
			readonly selections: ReadonlyMap<string, RegisteredCapabilityEntry>;
			readonly missing: readonly string[];
	  }
	| {
			readonly kind: "unresolved";
			readonly selections: ReadonlyMap<string, RegisteredCapabilityEntry>;
			readonly missing: readonly string[];
	  };

export interface CapabilityPreflightCandidate {
	readonly pluginId: string;
	readonly source: string;
	readonly provides?: readonly CapabilityDeclaration[];
	readonly providers: readonly CapabilityProvider[];
	readonly requiresCapabilities?: readonly string[];
}

export interface CapabilityPreflightResult {
	readonly availableCapabilities: ReadonlySet<string>;
	readonly rejected: ReadonlyMap<string, CapabilityPreflightError>;
}

/** Resolve requires against all candidate provider declarations before init(). */
export function preflightCapabilityRequirements(
	candidates: readonly CapabilityPreflightCandidate[],
): CapabilityPreflightResult {
	const rejected = new Map<string, CapabilityPreflightError>();
	for (const candidate of candidates) {
		try {
			validateCapabilityProviderMatch(
				candidate.pluginId,
				candidate.provides,
				candidate.providers,
			);
		} catch (error) {
			if (!(error instanceof CapabilityMatchError)) throw error;
			rejected.set(candidate.pluginId, error);
		}
	}
	let availableCapabilities = new Set<string>();
	let changed = true;
	while (changed) {
		changed = false;
		availableCapabilities = new Set<string>();
		for (const candidate of candidates) {
			if (rejected.has(candidate.pluginId)) continue;
			for (const provider of candidate.providers) {
				availableCapabilities.add(provider.capability);
			}
		}

		for (const candidate of candidates) {
			if (rejected.has(candidate.pluginId)) continue;
			const missing = (candidate.requiresCapabilities ?? []).filter(
				(capability) => !availableCapabilities.has(capability),
			);
			if (missing.length === 0) continue;
			rejected.set(
				candidate.pluginId,
				new CapabilityRequirementError(
					candidate.pluginId,
					candidate.source,
					missing,
				),
			);
			changed = true;
		}
	}
	return { availableCapabilities, rejected };
}
export class CapabilityRegistry {
	private readonly listeners = new Set<() => void>();
	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	private notify(): void {
		for (const listener of this.listeners) listener();
	}
	// capability id → providerId → entry
	private readonly byCapability = new Map<
		string,
		Map<string, RegisteredCapabilityEntry>
	>();
	// pluginId → list of (capability, providerId) it installed, for cleanup
	private readonly pluginInstalls = new Map<
		string,
		Array<{ capability: string; providerId: string }>
	>();
	// pluginId → requiresCapabilities as declared in manifest
	private readonly requiresByPlugin = new Map<string, readonly string[]>();

	/**
	 * Validate + install a plugin's providers against its manifest.provides.
	 * Throws {@link CapabilityMatchError} on any strict-match violation;
	 * caller MUST NOT proceed with plugin registration in that case.
	 *
	 * Duplicate `(capability, providerId)` from a different plugin is a
	 * warn-and-skip (later loader wins on registration order — Phase 1's
	 * explicit provider selection deprecates this).
	 */
	register(
		pluginId: string,
		provides: readonly CapabilityDeclaration[] | undefined,
		providers: readonly CapabilityProvider[] | undefined,
		requiresCapabilities: readonly string[] | undefined,
	): void {
		const provided = providers ?? [];
		validateCapabilityProviderMatch(pluginId, provides, provided);
		const newOwners = new Map<string, string>();
		for (const entry of provided) {
			for (const id of entry.ownedMethodIds ?? []) {
				const key = JSON.stringify([entry.capability, id]);
				const owner =
					newOwners.get(key) ??
					this.getProviders(entry.capability).find(
						({ provider }) =>
							provider.providerId !== entry.providerId &&
							provider.ownedMethodIds?.includes(id),
					)?.provider.providerId;
				if (owner) {
					throw new CapabilityMatchError(
						pluginId,
						`duplicate method ${entry.capability} / ${id} (owner ${owner})`,
					);
				}
				newOwners.set(key, entry.providerId);
			}
		}
		this.recordRequires(pluginId, requiresCapabilities);

		const installed: Array<{ capability: string; providerId: string }> = [];
		for (const entry of provided) {
			const bucket = this.byCapability.get(entry.capability) ?? new Map();
			if (bucket.has(entry.providerId)) {
				const owner = bucket.get(entry.providerId)?.ownerPluginId;
				console.warn(
					`[capability] duplicate ${entry.capability} providerId ${entry.providerId} from ${pluginId}; owner is ${owner ?? "unknown"}, skipping`,
				);
				continue;
			}
			bucket.set(entry.providerId, {
				capability: entry.capability,
				providerId: entry.providerId,
				ownerPluginId: pluginId,
				provider: entry,
			});
			this.byCapability.set(entry.capability, bucket);
			installed.push({
				capability: entry.capability,
				providerId: entry.providerId,
			});
		}
		this.pluginInstalls.set(pluginId, installed);
		this.notify();
	}
	unregister(pluginId: string): void {
		const installs = this.pluginInstalls.get(pluginId);
		if (!installs) return;
		for (const { capability, providerId } of installs) {
			const bucket = this.byCapability.get(capability);
			if (!bucket) continue;
			bucket.delete(providerId);
			if (bucket.size === 0) this.byCapability.delete(capability);
		}
		this.pluginInstalls.delete(pluginId);
		this.requiresByPlugin.delete(pluginId);
		this.notify();
	}

	clear(): void {
		this.byCapability.clear();
		this.pluginInstalls.clear();
		this.requiresByPlugin.clear();
		this.notify();
	}

	has(capability: string): boolean {
		const bucket = this.byCapability.get(capability);
		return !!bucket && bucket.size > 0;
	}

	get(
		capability: string,
		providerId: string,
	): RegisteredCapabilityEntry | undefined {
		return this.byCapability.get(capability)?.get(providerId);
	}

	getProviders(capability: string): readonly RegisteredCapabilityEntry[] {
		const bucket = this.byCapability.get(capability);
		return bucket ? Array.from(bucket.values()) : [];
	}

	/** Snapshot used by settings UI. Sorted for deterministic rendering. */
	listCapabilities(): readonly {
		readonly capability: string;
		readonly providers: readonly string[];
	}[] {
		const capabilities = new Set(this.byCapability.keys());
		for (const required of this.requiresByPlugin.values()) {
			for (const capability of required) capabilities.add(capability);
		}
		return Array.from(capabilities)
			.map((capability) => ({
				capability,
				providers: Array.from(
					this.byCapability.get(capability)?.keys() ?? [],
				).sort(),
			}))
			.sort((left, right) => left.capability.localeCompare(right.capability));
	}

	/**
	 * Report recorded requirements that are no longer satisfied by the live
	 * registry after runtime unregister/dispose. Initial loading uses the
	 * preflight function above for hard rejection before init().
	 */
	resolveRequires(): ReadonlyMap<string, readonly string[]> {
		const unresolved = new Map<string, string[]>();
		for (const [pluginId, requires] of this.requiresByPlugin) {
			const missing = requires.filter((cap) => !this.has(cap));
			if (missing.length > 0) unresolved.set(pluginId, missing);
		}
		return unresolved;
	}

	/**
	 * Resolve a ProviderSet — a mutually-compatible set of providers, one per
	 * requested capability id (docs/rimecut-refactor.md §5.1 Provider 组合约束).
	 *
	 * Explicit pins must match exactly. An unavailable pin is a failed
	 * selection, not permission to execute the first registered provider.
	 * Fallback replaces the complete requested set; partial defaults cannot
	 * be combined with primary selections that may own incompatible handles.
	 */
	resolveProviderSet(request: ProviderSetRequest): ProviderSetResolution {
		const selections = new Map<string, RegisteredCapabilityEntry>();
		const missing: string[] = [];
		const requested = [...request.capabilities];
		for (const capability of requested) {
			const preferred = request.preferred?.[capability];
			const bucket = this.byCapability.get(capability);
			if (!bucket || bucket.size === 0) {
				missing.push(capability);
				continue;
			}
			const entry = preferred
				? bucket.get(preferred)
				: bucket.values().next().value;
			if (!entry) {
				missing.push(capability);
				continue;
			}
			selections.set(capability, entry);
		}
		if (missing.length === 0) {
			return { kind: "resolved", selections };
		}
		if (!request.webWasmFallback) {
			return { kind: "unresolved", selections, missing };
		}
		const fallback = new Map<string, RegisteredCapabilityEntry>();
		for (const capability of requested) {
			const stub = request.webWasmFallback[capability];
			if (!stub) {
				return { kind: "unresolved", selections, missing };
			}
			fallback.set(capability, stub);
		}
		return { kind: "fallback", selections: fallback, missing };
	}

	private recordRequires(
		pluginId: string,
		requiresCapabilities: readonly string[] | undefined,
	): void {
		if (!requiresCapabilities || requiresCapabilities.length === 0) {
			this.requiresByPlugin.delete(pluginId);
			return;
		}
		this.requiresByPlugin.set(pluginId, requiresCapabilities);
	}
}

export const capabilityRegistry = new CapabilityRegistry();
