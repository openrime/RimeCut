import type {
	CompositorService,
	MediaPipelineService,
	MediaSource,
	TexturePipelineService,
} from "./pipelines";
import type { RimeCutPlatform } from "./plugin-manifest";

export const CODEC_BACKEND_API_VERSION = 1;

export type CodecBackendPreference = "native" | "web";
export type CodecBackendOperation = "decode" | "encode";
export type CodecName = "h264" | "hevc";
export type DecodeCodecName = CodecName | "prores";
export type NativeGpuInterop = "metal" | "d3d11" | "ahardwarebuffer" | "none";

export interface CodecDimensions {
	readonly width: number;
	readonly height: number;
}

export type CodecEncodeMaxDimensions = Readonly<
	Partial<Record<CodecName, CodecDimensions>>
>;

/**
 * Spec-level maximum coded dimensions (H.264 Level 5.2 / HEVC Level 6.2)
 * used only when a native codec plugin does not report hardware-probed
 * `encode.maxDimensions`.
 */
export const SPEC_MAX_ENCODE_DIMENSIONS: Readonly<
	Record<CodecName, CodecDimensions>
> = {
	h264: { width: 4096, height: 2304 },
	hevc: { width: 8192, height: 4320 },
};

export const CODEC_ERROR_CODES = [
	"backend-not-selected",
	"plugin-not-loaded",
	"abi-mismatch",
	"platform-unsupported",
	"source-unsupported",
	"codec-unsupported",
	"container-unsupported",
	"runtime-initialization-failed",
	"native-media-unavailable",
	"native-preview-unavailable",
	"native-video-export-unavailable",
	"native-audio-export-unavailable",
	"gpu-interop-unavailable",
	"decoder-open-failed",
	"decode-failed",
	"encoder-begin-failed",
	"fence-timeout",
	"stale-generation",
	"resource-budget-exceeded",
	"output-cancelled",
	"output-cleanup-failed",
	"manual-cleanup-required",
	"device-lost",
	"surface-error",
] as const;

export type CodecErrorCode = (typeof CODEC_ERROR_CODES)[number];

export function isCodecErrorCode(value: unknown): value is CodecErrorCode {
	return CODEC_ERROR_CODES.some((code) => code === value);
}

export interface CodecTerminalError {
	readonly code: CodecErrorCode;
	readonly recoverable: boolean;
	readonly platformDetail?: string;
}

export interface CodecCapabilities {
	readonly protocolVersion: 4;
	readonly platform: RimeCutPlatform;
	readonly decode: {
		readonly available: boolean;
		readonly codecs: readonly DecodeCodecName[];
		readonly sourceKinds: readonly MediaSource["kind"][];
		readonly gpuInterop: NativeGpuInterop;
		readonly dualTrack: boolean;
		readonly path?: string;
	};
	readonly encode: {
		readonly available: boolean;
		readonly codecs: readonly CodecName[];
		readonly containers: readonly "mp4"[];
		readonly audioMux: boolean;
		readonly gpuInput: boolean;
		readonly maxDimensions?: CodecEncodeMaxDimensions;
		readonly path?: string;
	};
}

export interface CodecBackendServices {
	readonly media: MediaPipelineService;
	readonly texture: TexturePipelineService;
	readonly compositor: CompositorService;
}

export interface CodecBackendActivationContext {
	readonly operation: CodecBackendOperation;
	readonly epoch: number;
}

export interface CodecBackendExtension {
	readonly id: CodecBackendPreference;
	readonly apiVersion: number;
	readonly services?: CodecBackendServices;
	capabilities(): CodecCapabilities | Promise<CodecCapabilities>;
	activate?(context: CodecBackendActivationContext): void | Promise<void>;
	deactivate?(context: CodecBackendActivationContext): void | Promise<void>;
	diagnostics?():
		| Readonly<Record<string, unknown>>
		| Promise<Readonly<Record<string, unknown>>>;
	dispose?(): void | Promise<void>;
}

/** Stable identity for one backend-owned media session. */
export interface CodecSessionLease {
	readonly id: string;
	readonly operation: CodecBackendOperation;
	readonly backendId: CodecBackendPreference;
	readonly epoch: number;
	readonly generation: number;
	close(): void | Promise<void>;
}

export interface CodecDecodeSessionRequest {
	readonly operation: "decode";
	readonly mediaId: string;
	readonly source: MediaSource;
	readonly epoch: number;
	readonly generation: number;
}

export interface CodecEncodeSessionRequest {
	readonly operation: "encode";
	readonly mediaId: string;
	readonly epoch: number;
	readonly generation: number;
}

export type CodecSessionRequest =
	| CodecDecodeSessionRequest
	| CodecEncodeSessionRequest;

export interface CodecSelectionState {
	readonly configured: CodecBackendPreference;
	readonly selected: CodecBackendPreference | null;
	readonly epoch: number;
	readonly terminalError: CodecTerminalError | null;
	readonly capabilities: CodecCapabilities | null;
}

export interface CodecRouterSnapshot {
	readonly decode: CodecSelectionState;
	readonly encode: CodecSelectionState;
	readonly autoFallbackCount: 0;
}

export interface CodecRouterDiagnostics {
	readonly snapshot: CodecRouterSnapshot;
	readonly backends: Readonly<
		Record<
			string,
			{
				readonly capabilities?: CodecCapabilities;
				readonly details?: Readonly<Record<string, unknown>>;
				readonly error?: string;
			}
		>
	>;
}

export class CodecBackendFailure extends Error {
	constructor(readonly terminal: CodecTerminalError) {
		super(terminal.platformDetail ?? terminal.code);
		this.name = "CodecBackendFailure";
	}
}

export class CodecBackendRouter {
	private readonly backends = new Map<
		CodecBackendPreference,
		CodecBackendExtension
	>();
	private readonly listeners = new Set<() => void>();
	private epoch = 0;
	private states: Record<CodecBackendOperation, CodecSelectionState>;

	constructor(initial: {
		readonly decode: CodecBackendPreference;
		readonly encode: CodecBackendPreference;
	}) {
		this.states = {
			decode: emptySelection(initial.decode),
			encode: emptySelection(initial.encode),
		};
	}

	register(backend: CodecBackendExtension): boolean {
		if (
			backend.apiVersion !== CODEC_BACKEND_API_VERSION ||
			this.backends.has(backend.id)
		) {
			return false;
		}
		this.backends.set(backend.id, backend);
		this.notify();
		return true;
	}

	async unregister(id: CodecBackendPreference): Promise<boolean> {
		const backend = this.backends.get(id);
		if (!backend) return false;
		for (const operation of ["decode", "encode"] as const) {
			const state = this.states[operation];
			if (state.selected !== id) continue;
			const epoch = ++this.epoch;
			await backend.deactivate?.({ operation, epoch });
			this.states = {
				...this.states,
				[operation]: {
					...state,
					selected: null,
					epoch,
					capabilities: null,
					terminalError: terminal(
						"plugin-not-loaded",
						`Codec backend "${id}" was unloaded`,
					),
				},
			};
		}
		this.backends.delete(id);
		await backend.dispose?.();
		this.notify();
		return true;
	}

	get(id: CodecBackendPreference): CodecBackendExtension | undefined {
		return this.backends.get(id);
	}

	getSelected(
		operation: CodecBackendOperation,
	): CodecBackendExtension | undefined {
		const state = this.states[operation];
		return state.selected ? this.backends.get(state.selected) : undefined;
	}

	getSnapshot(): CodecRouterSnapshot {
		return {
			decode: this.states.decode,
			encode: this.states.encode,
			autoFallbackCount: 0,
		};
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	async getDiagnostics(): Promise<CodecRouterDiagnostics> {
		const backends: Record<
			string,
			{
				capabilities?: CodecCapabilities;
				details?: Readonly<Record<string, unknown>>;
				error?: string;
			}
		> = {};
		for (const [id, backend] of this.backends) {
			try {
				backends[id] = {
					capabilities: await backend.capabilities(),
					details: await backend.diagnostics?.(),
				};
			} catch (error) {
				backends[id] = {
					error:
						error instanceof Error
							? error.message
							: typeof error === "object" &&
									error !== null &&
									"message" in error
								? String(error.message)
								: String(error),
				};
			}
		}
		return { snapshot: this.getSnapshot(), backends };
	}

	async initialize(): Promise<boolean> {
		const decode = await this.select("decode", this.states.decode.configured);
		const encode = await this.select("encode", this.states.encode.configured);
		return decode && encode;
	}

	selectDecode(preference: CodecBackendPreference): Promise<boolean> {
		return this.select("decode", preference);
	}

	selectEncode(preference: CodecBackendPreference): Promise<boolean> {
		return this.select("encode", preference);
	}

	retry(operation: CodecBackendOperation): Promise<boolean> {
		return this.select(operation, this.states[operation].configured);
	}
	async terminate(
		operation: CodecBackendOperation,
		error: CodecTerminalError,
	): Promise<boolean> {
		const state = this.states[operation];
		const selected = state.selected;
		if (!selected) return false;
		const backend = this.backends.get(selected);
		const epoch = ++this.epoch;
		this.states = {
			...this.states,
			[operation]: {
				...state,
				selected: null,
				epoch,
				capabilities: null,
				terminalError: error,
			},
		};
		this.notify();
		try {
			await backend?.deactivate?.({ operation, epoch });
		} catch {
			// Preserve the session failure that caused termination; teardown is best effort.
		}
		return true;
	}

	private async select(
		operation: CodecBackendOperation,
		preference: CodecBackendPreference,
	): Promise<boolean> {
		const current = this.states[operation];
		// Re-selecting the active backend must not tear its sessions down and
		// rebuild them: the settings control reports the selection, and a
		// rebuild here released decoder and GPU resources for no change.
		if (current.selected === preference && current.terminalError === null) {
			return true;
		}
		const transitionEpoch = ++this.epoch;
		const previousState = this.states[operation];
		const previous = previousState.selected
			? this.backends.get(previousState.selected)
			: undefined;
		this.states = {
			...this.states,
			[operation]: {
				configured: preference,
				selected: null,
				epoch: transitionEpoch,
				terminalError: null,
				capabilities: null,
			},
		};
		this.notify();

		if (previous) {
			try {
				await previous.deactivate?.({ operation, epoch: transitionEpoch });
			} catch (error) {
				if (this.isCurrent(operation, transitionEpoch)) {
					this.fail(
						operation,
						transitionEpoch,
						toTerminal(error, "runtime-initialization-failed"),
					);
				}
				return false;
			}
		}

		const candidate = this.backends.get(preference);
		if (!candidate) {
			this.fail(
				operation,
				transitionEpoch,
				terminal(
					"plugin-not-loaded",
					`Codec backend "${preference}" is not registered`,
				),
			);
			return false;
		}

		try {
			const capabilities = await candidate.capabilities();
			if (!this.isCurrent(operation, transitionEpoch)) return false;
			if (!capabilities[operation].available) {
				this.fail(
					operation,
					transitionEpoch,
					terminal(
						operation === "decode"
							? "native-media-unavailable"
							: "native-video-export-unavailable",
						`${preference} ${operation} is unavailable`,
					),
				);
				return false;
			}
			await candidate.activate?.({ operation, epoch: transitionEpoch });
			if (!this.isCurrent(operation, transitionEpoch)) {
				await candidate.deactivate?.({ operation, epoch: transitionEpoch });
				return false;
			}
			this.states = {
				...this.states,
				[operation]: {
					configured: preference,
					selected: preference,
					epoch: transitionEpoch,
					terminalError: null,
					capabilities,
				},
			};
			this.notify();
			return true;
		} catch (error) {
			if (this.isCurrent(operation, transitionEpoch)) {
				this.fail(
					operation,
					transitionEpoch,
					toTerminal(error, "runtime-initialization-failed"),
				);
			}
			return false;
		}
	}

	/**
	 * Enter the transitional `selected: null` state before an external decode
	 * switch drains the outgoing backend and projects provider locks.
	 */
	beginDecodeTransition(preference: CodecBackendPreference): number {
		const transitionEpoch = ++this.epoch;
		this.states = {
			...this.states,
			decode: {
				configured: preference,
				selected: null,
				epoch: transitionEpoch,
				terminalError: null,
				capabilities: null,
			},
		};
		this.notify();
		return transitionEpoch;
	}

	isDecodeEpochCurrent(epoch: number): boolean {
		return this.isCurrent("decode", epoch);
	}

	/** Read model update after the authoritative Session transaction commits. */
	confirmDecodeSelection(
		preference: CodecBackendPreference,
		capabilities: CodecCapabilities,
		epoch?: number,
	): void {
		if (epoch !== undefined && !this.isCurrent("decode", epoch)) return;
		this.states = {
			...this.states,
			decode: {
				configured: preference,
				selected: preference,
				capabilities,
				terminalError: null,
				epoch: epoch ?? ++this.epoch,
			},
		};
		this.notify();
	}
	reportDecodeSelectionFailure(
		preference: CodecBackendPreference,
		error: unknown,
	): void {
		const committed =
			typeof error === "object" &&
			error !== null &&
			"detail" in error &&
			typeof error.detail === "object" &&
			error.detail !== null &&
			"committed" in error.detail &&
			error.detail.committed === true;
		this.states = {
			...this.states,
			decode: {
				...this.states.decode,
				configured: preference,
				selected: committed ? preference : this.states.decode.selected,
				terminalError: toTerminal(error, "runtime-initialization-failed"),
			},
		};
		this.notify();
	}

	private isCurrent(operation: CodecBackendOperation, epoch: number): boolean {
		return this.states[operation].epoch === epoch;
	}

	private fail(
		operation: CodecBackendOperation,
		epoch: number,
		error: CodecTerminalError,
	): void {
		if (!this.isCurrent(operation, epoch)) return;
		this.states = {
			...this.states,
			[operation]: {
				...this.states[operation],
				selected: null,
				capabilities: null,
				terminalError: error,
			},
		};
		this.notify();
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}
}

function emptySelection(
	configured: CodecBackendPreference,
): CodecSelectionState {
	return {
		configured,
		selected: null,
		epoch: 0,
		terminalError: null,
		capabilities: null,
	};
}

function terminal(
	code: CodecErrorCode,
	platformDetail: string,
): CodecTerminalError {
	return { code, recoverable: false, platformDetail };
}

function toTerminal(
	error: unknown,
	fallback: CodecErrorCode,
): CodecTerminalError {
	if (error instanceof CodecBackendFailure) return error.terminal;
	return terminal(
		fallback,
		error instanceof Error
			? error.message
			: typeof error === "object" && error !== null && "message" in error
				? String(error.message)
				: String(error),
	);
}
