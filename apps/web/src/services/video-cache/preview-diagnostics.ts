export type PreviewFrameAccessPath = "sync" | "exact";

export interface PreviewFrameDiagnostic {
	readonly mediaId: string;
	/** Composite decoder identity when the request is clip-instance scoped. */
	readonly pipelineKey?: string;
	readonly requestedSourceSeconds: number;
	readonly requestedSourceFrame: number;
	readonly actualSourceSeconds: number | null;
	readonly actualSourceFrame: number | null;
	readonly accessPath: PreviewFrameAccessPath;
	readonly playing: boolean;
	readonly scrubbing: boolean;
	readonly explicitSeek: boolean;
}

export interface PreviewDecodeDiagnostic {
	readonly mediaId: string;
	readonly pipelineKey?: string;
	readonly fifoLen: number;
	readonly fifoCap: number;
	readonly pending0: number;
	readonly pending1: number;
	readonly lastDecodedIndex: number;
	readonly outputCursor: number;
	readonly hasHeldFrame: boolean;
	readonly heldFrameIndex: number;
	readonly fifoHeadIndex: number;
	readonly fifoTailIndex: number;
	readonly seeking: boolean;
	readonly state: string;
	readonly latestAccessPath: PreviewFrameAccessPath | null;
}

export type PreviewDiagnosticStage = "main-thread" | "worker";

type PreviewSnapshot = {
	timelineFrame: number;
	stage: PreviewDiagnosticStage;
	diagnostics: readonly PreviewFrameDiagnostic[];
	decoder: readonly PreviewDecodeDiagnostic[];
};
let startedAt = now();
let attempts = 0;
let presentations = 0;
let lastAttempt: PreviewSnapshot = {
	timelineFrame: -1,
	stage: "main-thread",
	diagnostics: [],
	decoder: [],
};
let lastPresentation: (PreviewSnapshot & { presented: boolean }) | null = null;
let lastQueue: unknown = null;

/** Presentation diagnostics only; never changes scheduling or editing authority. */
export function recordPreviewQueueState(queue: unknown): void {
	lastQueue = queue;
}

export function recordPreviewFrameRequest(
	diagnostic: PreviewFrameDiagnostic,
): void {
	latestByMedia.set(diagnostic.mediaId, diagnostic);
}

const latestByMedia = new Map<string, PreviewFrameDiagnostic>();

export function snapshotPreviewFrameDiagnostics(): readonly PreviewFrameDiagnostic[] {
	return [...latestByMedia.values()];
}

export function recordPreviewFrameAttempt({
	timelineFrame,
	stage,
	diagnostics = snapshotPreviewFrameDiagnostics(),
	decoder = [],
}: {
	timelineFrame: number;
	stage: PreviewDiagnosticStage;
	diagnostics?: readonly PreviewFrameDiagnostic[];
	decoder?: readonly PreviewDecodeDiagnostic[];
}): void {
	attempts++;
	lastAttempt = { timelineFrame, stage, diagnostics, decoder };
	flushIfDue();
}

export function recordPreviewFramePresentation({
	timelineFrame,
	stage,
	presented,
	diagnostics = snapshotPreviewFrameDiagnostics(),
	decoder = [],
}: {
	timelineFrame: number;
	stage: PreviewDiagnosticStage;
	presented: boolean;
	diagnostics?: readonly PreviewFrameDiagnostic[];
	decoder?: readonly PreviewDecodeDiagnostic[];
}): void {
	presentations++;
	lastPresentation = {
		timelineFrame,
		stage,
		presented,
		diagnostics,
		decoder,
	};
	flushIfDue();
}

function flushIfDue(): void {
	const current = now();
	const elapsed = current - startedAt;
	if (elapsed < 1_000) return;
	if (isPreviewDiagnosticsEnabled()) {
		console.log(
			"[preview-frame-diagnostics]",
			JSON.stringify({
				elapsedSec: (elapsed / 1_000).toFixed(2),
				attempts,
				presentations,
				lastAttempt,
				lastPresentation,
				queue: lastQueue,
			}),
		);
	}
	startedAt = current;
	attempts = 0;
	presentations = 0;
	lastAttempt = {
		timelineFrame: -1,
		stage: "main-thread",
		diagnostics: [],
		decoder: [],
	};
	lastPresentation = null;
}

function isPreviewDiagnosticsEnabled(): boolean {
	// Same opt-in gate as [preview-telemetry] in the preview panel — off by
	// default so the per-second frame trace stays out of routine console noise.
	if (typeof localStorage === "undefined") return false;
	try {
		return localStorage.getItem("rimecut.previewTelemetry") === "1";
	} catch {
		return false;
	}
}
function now(): number {
	return typeof performance !== "undefined" ? performance.now() : Date.now();
}
