import type {
	CompositorService,
	DecodedFrame,
	MediaPipelineService,
	MediaSource,
	TexturePipelineService,
} from "./pipelines";
import type { RimeCutPlatform } from "./plugin-manifest";

export const CODEC_BACKEND_API_VERSION = 1;
export const NATIVE_CODEC_PROTOCOL_MAJOR = 4;

export type CodecBackendId = "native" | "web" | (string & {});
export type CodecBackendPreference = CodecBackendId;
export type CodecExecutionBinding = "web" | "native";
export type CodecBackendOperation = "decode" | "encode";
export type CodecName = "h264" | "hevc";
export type DecodeCodecName = CodecName | "prores";
export type NativeGpuInterop = "metal" | "d3d11" | "ahardwarebuffer" | "none";

export interface CodecProtocolDescriptor {
	readonly major: number;
	readonly minor: number;
	readonly capabilities?: readonly string[];
}

export function resolveCodecProtocol(
	capabilities: Pick<CodecCapabilities, "protocolVersion"> & {
		readonly protocol?: CodecProtocolDescriptor;
	},
): {
	readonly major: number;
	readonly minor: number;
	readonly capabilities: readonly string[];
} {
	const major = capabilities.protocol?.major ?? capabilities.protocolVersion;
	const minor = capabilities.protocol?.minor ?? 0;
	const features = capabilities.protocol?.capabilities ?? [];
	return { major, minor, capabilities: features };
}

export function isCompatibleCodecProtocol(
	capabilities: Pick<CodecCapabilities, "protocolVersion"> & {
		readonly protocol?: CodecProtocolDescriptor;
	},
	expectedMajor = NATIVE_CODEC_PROTOCOL_MAJOR,
	requiredCapabilities: readonly string[] = [],
): boolean {
	const resolved = resolveCodecProtocol(capabilities);
	if (
		!Number.isInteger(resolved.major) ||
		resolved.major !== expectedMajor ||
		!Number.isInteger(resolved.minor) ||
		resolved.minor < 0
	) {
		return false;
	}
	if (requiredCapabilities.length === 0) return true;
	const declared = new Set(resolved.capabilities);
	return requiredCapabilities.every((capability) => declared.has(capability));
}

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
	readonly protocolVersion: number;
	readonly protocol?: CodecProtocolDescriptor;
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

export type CodecFrameAcquireMode =
	| "playback-non-blocking"
	| "scrub-latest"
	| "exact-blocking"
	| "sequential-export";

export type CodecTrackLayout = "single" | "dual-stereo";

export interface CodecSessionFrameLease {
	readonly primary: DecodedFrame;
	readonly secondary?: DecodedFrame | null;
	readonly actualPtsUs: number;
	readonly durationUs?: number | null;
	release?(): void | Promise<void>;
}

/**
 * Backend-neutral semantic codec session primitives.
 * Prefetch depth, slot rings, dual-track pairing, and GOP stepping remain
 * private to each provider implementation.
 */
export interface CodecSession {
	openOccurrence(input: {
		readonly sessionId: string;
		readonly occurrenceId: string;
		readonly mediaId: string;
		readonly source: MediaSource;
		readonly trackLayout?: CodecTrackLayout;
	}): Promise<void>;
	hintPlaybackWindow(input: {
		readonly occurrenceId: string;
		readonly playheadPtsUs: number;
		readonly rate: number;
		readonly playing: boolean;
	}): void | Promise<void>;
	acquireFrame(input: {
		readonly occurrenceId: string;
		readonly targetPtsUs: number;
		readonly mode: CodecFrameAcquireMode;
	}): Promise<CodecSessionFrameLease | null>;
	drainAndClose(target: {
		readonly sessionId?: string;
		readonly occurrenceId?: string;
	}): Promise<void>;
}

export interface CodecVideoCacheTimelineItem {
	readonly mediaId: string;
	readonly source: MediaSource;
	readonly instanceKey?: string;
}

export interface CodecVideoCacheSource {
	getTimelineVideos(): CodecVideoCacheTimelineItem[];
	subscribe(listener: () => void): () => void;
}

export interface CodecPreviewClock {
	readonly heldSeconds: number;
	readonly readySeconds: number;
	readonly sourceEnded: boolean;
}

export type CodecRenderableFrame =
	| DecodedFrame
	| {
			readonly kind: "placeholder";
			readonly source: CanvasImageSource;
			readonly width: number;
			readonly height: number;
			readonly timestamp: number;
	  };

export interface CodecFrameRequest {
	readonly mediaId: string;
	readonly source: MediaSource;
	readonly time: number;
	readonly playbackRate?: number;
	readonly instanceKey?: string;
	readonly analysisLuma?: boolean;
}

/** Provider-owned runtime preview/scrub/exact video cache service. */
export interface CodecVideoCacheService {
	attach(source: CodecVideoCacheSource): void;
	clearAll(): void;
	clearVideo(input: { mediaId: string }): void;
	cancelPendingSeeks(): void;
	setPlaybackActive(active: boolean): void;
	setScrubbing(scrubbing: boolean): void;
	setCanvas2dPreviewActive?(active: boolean): void;
	beginScrubbing?(): () => void;
	subscribe(listener: () => void): () => void;
	releaseSourceOwner(owner: string): void | Promise<void>;
	setDecodeBackendEpoch?(epoch: number): void;
	releaseAll?(options?: { suspend?: boolean }): Promise<void>;
	resumeSessions?(): void;
	isSuspended?(): boolean;
	hasPendingSeek(): boolean;
	getFrameAt(request: CodecFrameRequest): Promise<CodecRenderableFrame | null>;
	getNextNativePreviewPair?(
		mediaId: string,
		instanceKey: string,
		frontPtsUs: number,
		orderedPlayback?: AbortSignal,
	): Promise<{ front: DecodedFrame; rear: DecodedFrame } | undefined>;
	getExactFrameAt(
		request: CodecFrameRequest & { readonly videoTrack?: 0 | 1 },
	): Promise<DecodedFrame | null>;
	getCurrentFrame(mediaId: string, instanceKey?: string): DecodedFrame | null;
	getDualFrameAtSync(input: {
		mediaId: string;
		time: number;
		instanceKey?: string;
	}): DecodedFrame | null;
	hasSecondaryTrack(mediaId: string, instanceKey?: string): boolean;
	getHeldFrameSourceSeconds?(
		mediaId: string,
		instanceKey?: string,
	): number | null;
	isPipelineEos?(mediaId: string, instanceKey?: string): boolean;
	getNativePreviewClock?(
		mediaId: string,
		instanceKey?: string,
	): CodecPreviewClock | null;
	warmUp?(input: {
		mediaId: string;
		source: MediaSource;
		time?: number;
		instanceKey?: string;
		analysisLuma?: boolean;
	}): Promise<boolean>;
	retainOnly?(
		targets: readonly { mediaId: string; instanceKey?: string }[],
	): void;
	getStats?(): unknown;
	getSeekDurationStats?(): unknown;
	resetSeekDurationStats?(): void;
}

export interface CodecExportVideoCacheRequest extends CodecFrameRequest {
	readonly exact?: boolean;
	readonly videoTrack?: 0 | 1;
}

/** Job-scoped export frame decode session supplied by an active codec provider. */
export interface CodecExportVideoCacheSession {
	getFrameAt(
		request: CodecExportVideoCacheRequest,
	): Promise<CodecRenderableFrame | null>;
	getExactFrameAt(
		request: CodecExportVideoCacheRequest,
	): Promise<CodecRenderableFrame | null>;
	hasSecondaryTrack(mediaId: string, instanceKey?: string): boolean;
	releaseSourceOwner(owner: string): void | Promise<void>;
	beginFrame?(): void;
	retireUnusedAfterFrame?(): Promise<void>;
	dispose(): Promise<void>;
}

export interface CodecBackendServices {
	readonly media: MediaPipelineService;
	readonly texture: TexturePipelineService;
	readonly compositor: CompositorService;
	readonly videoCache?: CodecVideoCacheService;
	readonly session?: CodecSession;
	createExportVideoCache?(context: {
		readonly jobId: string;
	}): CodecExportVideoCacheSession;
}

export interface CodecBackendActivationContext {
	readonly epoch: number;
	readonly sessionId?: string;
	readonly leaseId?: string;
	readonly leaseGeneration?: number;
}

export interface CodecBackendExtension {
	readonly id: CodecBackendId;
	readonly providerId?: string;
	readonly gpuProviderId?: string;
	readonly nativePluginId?: string;
	readonly binding?: CodecExecutionBinding;
	readonly label?: string;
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
	readonly backendId: CodecBackendId;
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

export interface CodecRouterSnapshot extends CodecSelectionState {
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
	private readonly backends = new Map<CodecBackendId, CodecBackendExtension>();
	private readonly listeners = new Set<() => void>();
	private epoch = 0;
	private state: CodecSelectionState;

	constructor(initial: CodecBackendPreference) {
		this.state = emptySelection(initial);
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

	async unregister(id: CodecBackendId): Promise<boolean> {
		const backend = this.backends.get(id);
		if (!backend) return false;
		if (this.state.selected === id) {
			const epoch = ++this.epoch;
			await backend.deactivate?.({ epoch });
			this.state = {
				...this.state,
				selected: null,
				epoch,
				capabilities: null,
				terminalError: terminal(
					"plugin-not-loaded",
					`Codec backend "${id}" was unloaded`,
				),
			};
		}
		this.backends.delete(id);
		await backend.dispose?.();
		this.notify();
		return true;
	}

	get(id: CodecBackendId): CodecBackendExtension | undefined {
		return this.backends.get(id);
	}

	list(): readonly CodecBackendExtension[] {
		return [...this.backends.values()];
	}

	findByProviderId(providerId: string): CodecBackendExtension | undefined {
		for (const backend of this.backends.values()) {
			if (backend.providerId === providerId || backend.id === providerId) {
				return backend;
			}
		}
		return undefined;
	}

	getSelected(): CodecBackendExtension | undefined {
		return this.state.selected
			? this.backends.get(this.state.selected)
			: undefined;
	}

	getSnapshot(): CodecRouterSnapshot {
		return {
			...this.state,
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
		return this.select(this.state.configured);
	}

	retry(): Promise<boolean> {
		return this.select(this.state.configured);
	}

	async terminate(error: CodecTerminalError): Promise<boolean> {
		const selected = this.state.selected;
		if (!selected) return false;
		const backend = this.backends.get(selected);
		const epoch = ++this.epoch;
		this.state = {
			...this.state,
			selected: null,
			epoch,
			capabilities: null,
			terminalError: error,
		};
		this.notify();
		try {
			await backend?.deactivate?.({ epoch });
		} catch {
			// Preserve the session failure that caused termination; teardown is best effort.
		}
		return true;
	}

	async select(preference: CodecBackendPreference): Promise<boolean> {
		if (
			this.state.selected === preference &&
			this.state.terminalError === null
		) {
			return true;
		}
		const transitionEpoch = ++this.epoch;
		const previous = this.state.selected
			? this.backends.get(this.state.selected)
			: undefined;
		this.state = {
			configured: preference,
			selected: null,
			epoch: transitionEpoch,
			terminalError: null,
			capabilities: null,
		};
		this.notify();

		if (previous) {
			try {
				await previous.deactivate?.({ epoch: transitionEpoch });
			} catch (error) {
				if (this.isCurrent(transitionEpoch)) {
					this.fail(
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
				transitionEpoch,
				terminal(
					"plugin-not-loaded",
					`Codec backend "${preference}" is not registered`,
				),
			);
			return false;
		}

		let activated = false;
		const retireCandidate = async () => {
			if (!activated) return;
			activated = false;
			try {
				await candidate.deactivate?.({ epoch: transitionEpoch });
			} catch {
				// Retain the activation/probe failure that triggered this cleanup.
			}
		};
		try {
			const capabilities = await candidate.capabilities();
			if (!this.isCurrent(transitionEpoch)) return false;
			if (!capabilities.decode.available) {
				this.fail(
					transitionEpoch,
					terminal(
						"native-media-unavailable",
						`${preference} codec backend is unavailable`,
					),
				);
				return false;
			}
			await candidate.activate?.({ epoch: transitionEpoch });
			activated = true;
			const activatedCapabilities = candidate.activate
				? await candidate.capabilities()
				: capabilities;
			if (!this.isCurrent(transitionEpoch)) {
				await retireCandidate();
				return false;
			}
			if (!activatedCapabilities.decode.available) {
				throw new CodecBackendFailure(
					terminal(
						"native-media-unavailable",
						`${preference} codec backend is unavailable after activation`,
					),
				);
			}
			this.state = {
				configured: preference,
				selected: preference,
				epoch: transitionEpoch,
				terminalError: null,
				capabilities: activatedCapabilities,
			};
			this.notify();
			return true;
		} catch (error) {
			await retireCandidate();
			if (this.isCurrent(transitionEpoch)) {
				this.fail(
					transitionEpoch,
					toTerminal(error, "runtime-initialization-failed"),
				);
			}
			return false;
		}
	}

	/** Read model update after the authoritative Session transaction commits. */
	confirmSelection(
		preference: CodecBackendPreference,
		capabilities: CodecCapabilities,
	): void {
		this.state = {
			configured: preference,
			selected: preference,
			capabilities,
			terminalError: null,
			epoch: ++this.epoch,
		};
		this.notify();
	}

	reportSelectionFailure(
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
		this.state = {
			...this.state,
			configured: preference,
			selected: committed ? preference : this.state.selected,
			terminalError: toTerminal(error, "runtime-initialization-failed"),
		};
		this.notify();
	}

	private isCurrent(epoch: number): boolean {
		return this.state.epoch === epoch;
	}

	private fail(epoch: number, error: CodecTerminalError): void {
		if (!this.isCurrent(epoch)) return;
		this.state = {
			...this.state,
			selected: null,
			capabilities: null,
			terminalError: error,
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
