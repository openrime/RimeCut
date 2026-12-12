import type { RimeCutPlatform } from "../../plugin-manifest";
import type { HeadlessSession } from "../session";

const activeProviderLeases = new WeakMap<
	HeadlessSession,
	ReadonlyMap<string, ProviderLease>
>();

/** Bind a host session to its live leases without widening the portable API. */
export function bindActiveProviderLeases(
	session: HeadlessSession,
	leases: ReadonlyMap<string, ProviderLease>,
): void {
	activeProviderLeases.set(session, leases);
}

/** Remove host-only lease visibility before session teardown begins. */
export function unbindActiveProviderLeases(session: HeadlessSession): void {
	activeProviderLeases.delete(session);
}

/** Resolve the implementation lease currently selected by a live host session. */
export function getActiveProviderLease<TImplementation = unknown>(
	session: HeadlessSession,
	capability: string,
): ProviderLease<TImplementation> | undefined {
	return activeProviderLeases.get(session)?.get(capability) as
		| ProviderLease<TImplementation>
		| undefined;
}

export type ProviderPriority = "primary" | "fallback";

export interface ProviderDefinitionDescriptor {
	readonly providerId: string;
	readonly capability: string;
	readonly capabilityVersion: string;
	readonly priority: ProviderPriority;
	readonly platforms: readonly RimeCutPlatform[];
	readonly compatibility?: Readonly<Record<string, unknown>>;
}

export interface ProviderAcquireContext {
	readonly sessionId: string;
	readonly platform: RimeCutPlatform;
}

export interface ProviderLease<TImplementation = unknown> {
	readonly descriptor: ProviderDefinitionDescriptor;
	readonly implementation: TImplementation;
	activate(): Promise<void>;
	drain(): Promise<void>;
	deactivate(): Promise<void>;
	dispose(): Promise<void>;
}

export interface RuntimeProviderFactory<TImplementation = unknown> {
	readonly descriptor: ProviderDefinitionDescriptor;
	acquire(
		context: ProviderAcquireContext,
	): Promise<ProviderLease<TImplementation>>;
}

export interface ProviderSetRequest {
	readonly sessionId: string;
	readonly platform: RimeCutPlatform;
	readonly capabilities: readonly string[];
	readonly preferred?: Readonly<Record<string, string | undefined>>;
	readonly publicFallback?: Readonly<Record<string, string | undefined>>;
}

export type ProviderSetResolutionReason =
	| "unavailable"
	| "incompatible"
	| "acquire-failed"
	| "activation-failed";

export interface ProviderSetResolution {
	readonly kind: "resolved" | "fallback";
	readonly reason?: ProviderSetResolutionReason;
	readonly providers: ReadonlyMap<string, string>;
}

export interface ProviderSetLease {
	readonly leases: ReadonlyMap<string, ProviderLease>;
	readonly resolution: ProviderSetResolution;
	activate(): Promise<void>;
	dispose(): Promise<void>;
}
export interface ProviderCatalogCapability {
	readonly capability: string;
	readonly providers: readonly string[];
}

class ProviderSetCleanupError extends Error {
	constructor(readonly cleanupCause: unknown) {
		super(
			cleanupCause instanceof Error
				? cleanupCause.message
				: String(cleanupCause),
		);
		this.name = "ProviderSetCleanupError";
	}
}

export class ProviderCatalog {
	private readonly factories = new Map<
		string,
		Map<string, RuntimeProviderFactory>
	>();

	register(factory: RuntimeProviderFactory): boolean {
		const providers =
			this.factories.get(factory.descriptor.capability) ?? new Map();
		if (providers.has(factory.descriptor.providerId)) return false;
		providers.set(factory.descriptor.providerId, factory);
		this.factories.set(factory.descriptor.capability, providers);
		return true;
	}

	has(capability: string): boolean {
		return (this.factories.get(capability)?.size ?? 0) > 0;
	}

	unregister(capability: string, providerId: string): boolean {
		const providers = this.factories.get(capability);
		if (!providers?.delete(providerId)) return false;
		if (providers.size === 0) this.factories.delete(capability);
		return true;
	}

	listCapabilities(): readonly ProviderCatalogCapability[] {
		return [...this.factories.entries()]
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([capability, providers]) => ({
				capability,
				providers: [...providers.keys()].sort(),
			}));
	}

	async acquire(request: ProviderSetRequest): Promise<ProviderSetLease> {
		const resolution = this.resolve(request);
		let fallbackAvailable = resolution.fallbackAvailable;
		let resolutionKind = resolution.kind;
		let resolutionReason = resolution.reason;
		let acquired: Map<string, ProviderLease>;
		try {
			acquired = await this.acquireFactories(request, resolution.selected);
		} catch (error) {
			if (error instanceof ProviderSetCleanupError || !fallbackAvailable) {
				throw error;
			}
			acquired = await this.acquireFactories(
				request,
				this.resolveFallback(request, error),
			);
			fallbackAvailable = false;
			resolutionKind = "fallback";
			resolutionReason = "acquire-failed";
		}

		const leases = acquired;
		return {
			leases,
			get resolution() {
				return {
					kind: resolutionKind,
					reason: resolutionReason,
					providers: new Map(
						[...leases].map(([capability, lease]) => [
							capability,
							lease.descriptor.providerId,
						]),
					),
				};
			},
			activate: async () => {
				try {
					await this.activateLeases(leases);
				} catch (error) {
					await this.disposeLeases(leases);
					if (!fallbackAvailable) throw error;
					const fallback = await this.acquireFactories(
						request,
						this.resolveFallback(request, error),
					);
					fallbackAvailable = false;
					resolutionKind = "fallback";
					resolutionReason = "activation-failed";
					for (const [capability, lease] of fallback) {
						leases.set(capability, lease);
					}
					try {
						await this.activateLeases(leases);
					} catch (fallbackError) {
						await this.disposeLeases(leases);
						throw fallbackError;
					}
				}
			},
			dispose: () => this.disposeLeases(leases),
		};
	}

	/**
	 * Validate a proposed live provider set using the descriptors on its actual
	 * leases.  Do not resolve identities through the factory registry here:
	 * unregister only affects future acquisitions, and re-registering an id
	 * must not rewrite the descriptor of an existing lease.
	 */
	validateProviderSet(
		providers: ReadonlyMap<string, ProviderDefinitionDescriptor>,
	): void {
		this.assertCompatibleDescriptors(providers.values());
	}

	async acquireOne(request: {
		readonly sessionId: string;
		readonly platform: RimeCutPlatform;
		readonly capability: string;
		readonly providerId: string;
	}): Promise<ProviderLease> {
		const provider = this.factories
			.get(request.capability)
			?.get(request.providerId);
		if (
			!provider ||
			!provider.descriptor.platforms.includes(request.platform)
		) {
			throw new Error(
				`preferred provider unavailable: ${request.capability}=${request.providerId}`,
			);
		}
		return provider.acquire({
			sessionId: request.sessionId,
			platform: request.platform,
		});
	}

	private resolve(request: ProviderSetRequest): {
		readonly selected: ReadonlyMap<string, RuntimeProviderFactory>;
		readonly fallbackAvailable: boolean;
		readonly kind: ProviderSetResolution["kind"];
		readonly reason?: ProviderSetResolutionReason;
	} {
		try {
			const selected = new Map<string, RuntimeProviderFactory>();
			for (const capability of request.capabilities) {
				const providers = this.factories.get(capability);
				if (!providers || providers.size === 0) {
					throw new Error(`provider capability unavailable: ${capability}`);
				}
				const preferred = request.preferred?.[capability];
				const candidates = [...providers.values()].filter((factory) =>
					factory.descriptor.platforms.includes(request.platform),
				);
				const factory = preferred
					? candidates.find((item) => item.descriptor.providerId === preferred)
					: candidates.sort((left, right) => {
							const priority =
								Number(right.descriptor.priority === "primary") -
								Number(left.descriptor.priority === "primary");
							return (
								priority ||
								left.descriptor.providerId.localeCompare(
									right.descriptor.providerId,
								)
							);
						})[0];
				if (!factory) {
					throw new Error(
						preferred
							? `preferred provider unavailable: ${capability}=${preferred}`
							: `provider unavailable for platform: ${capability}`,
					);
				}
				selected.set(capability, factory);
			}
			this.assertCompatible(selected);
			return {
				selected,
				fallbackAvailable:
					request.publicFallback !== undefined &&
					request.capabilities.some(
						(capability) =>
							request.publicFallback?.[capability] !==
							selected.get(capability)?.descriptor.providerId,
					),
				kind: "resolved",
			};
		} catch (error) {
			return {
				selected: this.resolveFallback(request, error),
				fallbackAvailable: false,
				kind: "fallback",
				reason: this.resolutionFailureReason(error),
			};
		}
	}

	private resolveFallback(
		request: ProviderSetRequest,
		originalError: unknown,
	): ReadonlyMap<string, RuntimeProviderFactory> {
		if (!request.publicFallback) throw originalError;
		const fallback = new Map<string, RuntimeProviderFactory>();
		for (const capability of request.capabilities) {
			const providerId = request.publicFallback[capability];
			const factory = providerId
				? this.factories.get(capability)?.get(providerId)
				: undefined;
			if (
				!factory ||
				!factory.descriptor.platforms.includes(request.platform)
			) {
				throw originalError;
			}
			fallback.set(capability, factory);
		}
		this.assertCompatible(fallback);
		return fallback;
	}

	private resolutionFailureReason(error: unknown): ProviderSetResolutionReason {
		return error instanceof Error &&
			error.message.startsWith("provider compatibility mismatch:")
			? "incompatible"
			: "unavailable";
	}

	private async acquireFactories(
		request: ProviderSetRequest,
		selected: ReadonlyMap<string, RuntimeProviderFactory>,
	): Promise<Map<string, ProviderLease>> {
		const acquired = new Map<string, ProviderLease>();
		try {
			for (const [capability, factory] of selected) {
				acquired.set(
					capability,
					await factory.acquire({
						sessionId: request.sessionId,
						platform: request.platform,
					}),
				);
			}
			return acquired;
		} catch (error) {
			try {
				await this.disposeLeases(acquired);
			} catch (cleanupError) {
				throw new ProviderSetCleanupError(cleanupError);
			}
			throw error;
		}
	}

	private async activateLeases(
		leases: ReadonlyMap<string, ProviderLease>,
	): Promise<void> {
		const activated: ProviderLease[] = [];
		try {
			for (const lease of leases.values()) {
				await lease.activate();
				activated.push(lease);
			}
		} catch (error) {
			for (const lease of activated.reverse()) {
				try {
					await lease.deactivate();
				} catch {
					// Continue cleanup so no provider remains active in a failed set.
				}
			}
			throw error;
		}
	}

	private async disposeLeases(
		leases: Map<string, ProviderLease>,
	): Promise<void> {
		let firstError: unknown;
		for (const lease of leases.values()) {
			try {
				await lease.dispose();
			} catch (error) {
				firstError ??= error;
			}
		}
		leases.clear();
		if (firstError) throw firstError;
	}

	private assertCompatible(
		selected: ReadonlyMap<string, RuntimeProviderFactory>,
	): void {
		this.assertCompatibleDescriptors(
			[...selected.values()].map((factory) => factory.descriptor),
		);
	}

	private assertCompatibleDescriptors(
		descriptors: Iterable<ProviderDefinitionDescriptor>,
	): void {
		const tags = new Map<string, unknown>();
		for (const descriptor of descriptors) {
			for (const [key, value] of Object.entries(
				descriptor.compatibility ?? {},
			)) {
				if (!tags.has(key)) {
					tags.set(key, value);
					continue;
				}
				if (!Object.is(tags.get(key), value)) {
					throw new Error(`provider compatibility mismatch: ${key}`);
				}
			}
		}
	}
}
