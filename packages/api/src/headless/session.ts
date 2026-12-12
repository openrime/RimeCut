/**
 * `HeadlessEngine` / `HeadlessSession` / `ExportJob` contract
 * (docs/rimecut-refactor.md §14.3.1, §14.3.2 lifecycle).
 *
 * The engine is a stateless factory that mints sessions; a session
 * owns exactly one `ProjectDocument`, its provider lock and every
 * long-lived resource (decoders, GPU contexts, worker pools). The
 * five lifecycle states drive the state machine defined in §14.3.2
 * (implemented in a later commit).
 *
 * Every long-running call (render, export) is cancellable through
 * the returned handle; the session drains providers at frame
 * boundaries before switching them (§14.3.2 "Provider 切换").
 */
import type { EngineError } from "./engine-error";
import type {
	TimelineEditCommand,
	TimelineEditResult,
} from "./timeline-command";
import type {
	FrameResult,
	MediaHandle,
	MediaSourceDescriptor,
} from "./portable-media";
import type {
	ProjectCommand,
	ProjectCommandResult,
	ProjectPatch,
} from "./project-command";
import type {
	ProjectDocument,
	ProjectRevision,
	ProviderSelection,
	ProviderSet,
} from "./project-document";

export const SESSION_LIFECYCLE_STATES = [
	"created",
	"initializing",
	"ready",
	"rendering",
	"exporting",
	"disposing",
	"disposed",
] as const;

export type SessionLifecycleState = (typeof SESSION_LIFECYCLE_STATES)[number];

export interface CapabilityDescriptor {
	readonly capability: string;
	readonly providers: readonly string[];
}

export interface SelectProviderRequest {
	readonly capability: string;
	readonly selection: ProviderSelection;
}

export interface RenderSurfaceDescriptor {
	/** Host-created preview attachment identity, independent of render semantics. */
	readonly previewSessionId?: string;
	readonly surfaceId: string;
	readonly kind: "offscreen-canvas" | "native-texture" | "headless-texture";
	readonly width: number;
	readonly height: number;
	readonly version: number;
}

export interface SessionDescriptor {
	readonly sessionId: string;
	readonly state: SessionLifecycleState;
	readonly projectId: string;
	readonly revision: ProjectRevision;
	/** Live provider identities (authored picks replaced by real fallbacks). */
	readonly providers: ProviderSet;
	/** Diagnosis of the catalog resolution behind `providers`, when one ran. */
	readonly providerResolution?: {
		readonly kind: "resolved" | "fallback";
		readonly reason?:
			| "unavailable"
			| "incompatible"
			| "acquire-failed"
			| "activation-failed";
		/** Provider ids that actually backed each acquired capability. */
		readonly providers: Readonly<Record<string, string>>;
	};
}

export interface SessionOpenOptions {
	readonly document: ProjectDocument;
	readonly userProviders?: ProviderSet;
	readonly signal?: AbortSignal;
}

export interface SessionRenderRequest {
	readonly sessionId: string;
	readonly surfaceId: string;
	readonly sceneId: string;
	readonly timeMicroseconds: number;
	readonly width: number;
	readonly height: number;
	readonly scale?: number;
	readonly sources: readonly MediaSourceDescriptor[];
	/** Runtime-provider-specific data-only frame/texture recipes. */
	readonly renderPayload?: Readonly<Record<string, unknown>>;
	readonly signal?: AbortSignal;
}

export interface SessionRenderResult {
	readonly sessionId: string;
	readonly surfaceId: string;
	readonly revision: ProjectRevision;
	readonly frames: readonly FrameResult[];
	readonly providers?: ProviderSet;
	/** Source-frame timestamps of layers actually rendered by this result. */
	readonly sourceFrames?: readonly {
		instanceKey: string;
		previewSessionId?: string;
		surfaceId?: string;
		frameIndex?: number;
		elementId: string;
		sourcePtsUs: number;
		elementLocalTime: number;
	}[];
	readonly motionGaugeStatuses?: Readonly<
		Record<
			string,
			{
				readonly reason:
					| "out-of-range"
					| "no-data"
					| "unknown-frame"
					| "service-unavailable"
					| "stabilization-disabled"
					| "missing-correction"
					| "failed"
					| null;
				readonly sourceTimeUs?: number;
			}
		>
	>;
}

export interface SessionSubscription {
	unsubscribe(): void;
}

export type SessionEvent =
	| { readonly type: "state-changed"; readonly next: SessionLifecycleState }
	| {
			readonly type: "project-patched";
			readonly revision: ProjectRevision;
			readonly patch: ProjectPatch;
	  }
	| {
			readonly type: "provider-changed";
			readonly capability: string;
			readonly providerId: string;
	  }
	| { readonly type: "error"; readonly error: EngineError };

export interface HeadlessSession {
	describe(): SessionDescriptor;
	snapshot(): Promise<ProjectDocument>;
	attachSurface(surface: RenderSurfaceDescriptor): Promise<void>;
	detachSurface(surfaceId: string): Promise<void>;
	openMedia(source: MediaSourceDescriptor): Promise<MediaHandle>;
	/** Merge media metadata without changing the registered source or decoder lifetime. */
	updateMediaMetadata(
		mediaId: string,
		metadata: Readonly<Record<string, unknown>>,
	): Promise<void>;
	closeMedia(mediaId: string): Promise<void>;
	releaseFrame(frameId: string): Promise<void>;
	selectProvider(request: SelectProviderRequest): Promise<ProjectCommandResult>;
	/**
	 * Execute a `TimelineEditCommand` (protocol v1). Sessions without a
	 * timeline executor MUST return a structured
	 * `edit-command-unsupported` failure — never throw, never partially
	 * mutate. Primary/related scenes and optional project settings commit atomically
	 * with one revision and patch event. History is recorded unless recordHistory is false.
	 */
	executeEdit(command: TimelineEditCommand): Promise<TimelineEditResult>;
	/** Task 2.1: authoritative edit history. Undo/redo re-apply the
	 * stored primary/related scene payloads and touched render/frame-rate settings as fresh
	 * revisions (monotonic, no time travel); any new edit clears the redo branch.
	 */
	undoEdit(): Promise<TimelineEditResult>;
	redoEdit(): Promise<TimelineEditResult>;
	/** Group boundaries are acknowledged in the same queue as edits.
	 * Groups combine history, not atomic transactions; they cannot span scenes. */
	beginEditGroup(label: string): Promise<void>;
	endEditGroup(): Promise<void>;
	apply(command: ProjectCommand): Promise<ProjectCommandResult>;
	render(request: SessionRenderRequest): Promise<SessionRenderResult>;
	export(request: ExportJobRequest): ExportJob;
	subscribe(listener: (event: SessionEvent) => void): SessionSubscription;
	dispose(): Promise<void>;
}

export interface HeadlessEngine {
	readonly apiVersion: string;
	openSession(options: SessionOpenOptions): Promise<HeadlessSession>;
	listSessions(): readonly SessionDescriptor[];
	listCapabilities(): readonly CapabilityDescriptor[];
}
export interface ExportJobRequest {
	readonly sessionId: string;
	readonly jobId: string;
	readonly sceneId: string;
	readonly destination: MediaSourceDescriptor;
	readonly startMicroseconds: number;
	readonly endMicroseconds: number;
	/** Bind the job to the captured document revision; a mismatch is rejected. */
	readonly documentRevision?: number;
	/** Host lease identity used to reject an incompatible provider set. */
	readonly providerSetId?: string;
	readonly encoderConfig?: Readonly<Record<string, unknown>>;
	readonly signal?: AbortSignal;
}

export type ExportJobStatus =
	| "queued"
	| "running"
	| "cancelled"
	| "succeeded"
	| "failed";

export interface ExportProgressUpdate {
	readonly jobId: string;
	readonly status: ExportJobStatus;
	readonly completedMicroseconds: number;
	readonly totalMicroseconds: number;
	readonly error?: EngineError;
}

export interface ExportOutput {
	readonly destination: MediaSourceDescriptor;
	readonly mimeType: string;
	readonly byteLength: number;
	readonly providerId: string;
}

export interface ExportResult {
	readonly jobId: string;
	readonly status: "succeeded" | "cancelled" | "failed";
	readonly output?: ExportOutput;
	readonly error?: EngineError;
}

export interface ExportJob {
	readonly jobId: string;
	readonly status: ExportJobStatus;
	cancel(): Promise<void>;
	progress(
		listener: (update: ExportProgressUpdate) => void,
	): SessionSubscription;
	result(): Promise<ExportResult>;
}

/** Host-owned IO for a Rust-scheduled export job. The document and provider
 * set are immutable snapshots captured synchronously by `Session.export`. */
export type ExportJobFactory = (context: {
	readonly request: ExportJobRequest;
	readonly document: ProjectDocument;
	readonly providerSet: ProviderSet;
}) => ExportJob;
