import type { ProgramPassSubmission, ShaderRegistration } from "@rimecut/api";

export type ShaderRegistrationPayload = Omit<
	ShaderRegistration,
	"onProgramPass"
>;

/** Standalone program passes and compute shaders register lazily on first reference. */
export function isDeferredPluginShader(shader: ShaderRegistration): boolean {
	return shader.onProgramPass === true || shader.stage === "compute";
}

/**
 * Inspect WGSL source (ignoring line and block comments) for uniform/struct
 * `.time` reads so time-free plugin shaders can deduplicate repeat display
 * ticks when source textures and pass parameters are unchanged.
 */
export function wgslReadsFrameTime(wgslSource: string): boolean {
	const stripped = wgslSource.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, " ");
	return /\.\s*time\b/.test(stripped);
}

/** Collect every pass shader ID referenced by a `ProgramPassSubmission`. */
export function collectProgramPassShaderIds(
	submission: ProgramPassSubmission,
): Set<string> {
	const shaders = new Set<string>();
	for (const pass of submission.passes) {
		if (typeof pass.shader === "string" && pass.shader.length > 0) {
			shaders.add(pass.shader);
		}
	}
	return shaders;
}

/** Strip host-only lifecycle hints before sending a shader signature to WASM or IPC. */
export function toShaderRegistrationPayload(
	shader: ShaderRegistration,
): ShaderRegistrationPayload {
	return {
		id: shader.id,
		wgslSource: shader.wgslSource,
		...(shader.stage === undefined ? {} : { stage: shader.stage }),
		...(shader.entryPoint === undefined
			? {}
			: { entryPoint: shader.entryPoint }),
		...(shader.bindings === undefined ? {} : { bindings: shader.bindings }),
		...(shader.withAux === undefined ? {} : { withAux: shader.withAux }),
		...(shader.requiresStorage === undefined
			? {}
			: { requiresStorage: shader.requiresStorage }),
	};
}

export interface StorageFilterOptions {
	readonly supportsStorageBuffers?: boolean;
	readonly onSkipStorage?: (shader: ShaderRegistration) => void;
}

/**
 * Backend-neutral plugin shader discovery, eager/deferred partitioning,
 * storage-buffer filtering, and registration state tracker.
 *
 * Sync transports (`WasmCompositor`) and async IPC transports
 * (`NativeCompositor`) share this policy while keeping their own sync/async
 * submission mechanics.
 */
export class PluginShaderRegistry {
	private readonly registeredIds = new Set<string>();
	private readonly skippedStorageIds = new Set<string>();
	private readonly deferredShaders = new Map<string, ShaderRegistration>();
	private readonly timeInvariantIds = new Set<string>();

	private recordTimeInvariance(shader: ShaderRegistration): void {
		if (wgslReadsFrameTime(shader.wgslSource)) {
			this.timeInvariantIds.delete(shader.id);
		} else {
			this.timeInvariantIds.add(shader.id);
		}
	}

	isTimeInvariant(id: string): boolean {
		return this.timeInvariantIds.has(id);
	}

	observeShaders(groups: Iterable<readonly ShaderRegistration[]>): void {
		for (const shaders of groups) {
			for (const shader of shaders) {
				this.recordTimeInvariance(shader);
				if (isDeferredPluginShader(shader)) {
					this.deferredShaders.set(shader.id, shader);
				}
			}
		}
	}

	hasRegistered(id: string): boolean {
		return this.registeredIds.has(id);
	}

	hasSkippedStorage(id: string): boolean {
		return this.skippedStorageIds.has(id);
	}

	hasDeferredShaders(): boolean {
		return this.deferredShaders.size > 0;
	}

	markRegistered(id: string): void {
		this.registeredIds.add(id);
	}

	reset(): void {
		this.registeredIds.clear();
		this.skippedStorageIds.clear();
		this.deferredShaders.clear();
		this.timeInvariantIds.clear();
	}

	/**
	 * Partition dispatched plugin shaders into deferred registrations (stored
	 * until referenced) and unregistered eager shaders ready to install.
	 */
	collectPendingEagerShaders(
		groups: Iterable<readonly ShaderRegistration[]>,
		options: StorageFilterOptions = {},
	): ShaderRegistration[] {
		const pending: ShaderRegistration[] = [];
		const seen = new Set<string>();
		for (const shaders of groups) {
			for (const shader of shaders) {
				this.recordTimeInvariance(shader);
				if (isDeferredPluginShader(shader)) {
					this.deferredShaders.set(shader.id, shader);
					continue;
				}
				if (
					seen.has(shader.id) ||
					this.registeredIds.has(shader.id) ||
					this.skippedStorageIds.has(shader.id)
				) {
					continue;
				}
				seen.add(shader.id);
				if (
					options.supportsStorageBuffers === false &&
					shader.requiresStorage
				) {
					this.skippedStorageIds.add(shader.id);
					options.onSkipStorage?.(shader);
					continue;
				}
				pending.push(shader);
			}
		}
		return pending;
	}

	/**
	 * Filter an already-collected shader batch once `supportsStorageBuffers`
	 * has been resolved asynchronously, excluding IDs that became registered or
	 * skipped in the meantime.
	 */
	filterForStorageSupport(
		shaders: readonly ShaderRegistration[],
		supportsStorageBuffers: boolean,
		onSkipStorage?: (shader: ShaderRegistration) => void,
	): ShaderRegistration[] {
		const admissible: ShaderRegistration[] = [];
		for (const shader of shaders) {
			if (
				this.registeredIds.has(shader.id) ||
				this.skippedStorageIds.has(shader.id)
			) {
				continue;
			}
			if (shader.requiresStorage && !supportsStorageBuffers) {
				this.skippedStorageIds.add(shader.id);
				onSkipStorage?.(shader);
				continue;
			}
			admissible.push(shader);
		}
		return admissible;
	}

	/**
	 * Resolve deferred shaders referenced by a frame or program-pass submission.
	 * Optional `refreshGroups` updates known deferred shaders before lookup so
	 * late-registered compute/program plugins are discovered immediately.
	 */
	collectPendingDeferredShaders(
		shaderIds: Iterable<string>,
		options: StorageFilterOptions & {
			readonly refreshGroups?: Iterable<readonly ShaderRegistration[]>;
		} = {},
	): ShaderRegistration[] {
		if (options.refreshGroups) {
			for (const shaders of options.refreshGroups) {
				for (const shader of shaders) {
					this.recordTimeInvariance(shader);
					if (isDeferredPluginShader(shader)) {
						this.deferredShaders.set(shader.id, shader);
					}
				}
			}
		}
		if (this.deferredShaders.size === 0) return [];
		const pending: ShaderRegistration[] = [];
		const seen = new Set<string>();
		for (const shaderId of shaderIds) {
			if (
				!shaderId ||
				seen.has(shaderId) ||
				this.registeredIds.has(shaderId) ||
				this.skippedStorageIds.has(shaderId)
			) {
				continue;
			}
			seen.add(shaderId);
			const shader = this.deferredShaders.get(shaderId);
			if (!shader) continue;
			if (options.supportsStorageBuffers === false && shader.requiresStorage) {
				this.skippedStorageIds.add(shader.id);
				options.onSkipStorage?.(shader);
				continue;
			}
			pending.push(shader);
		}
		return pending;
	}
}
