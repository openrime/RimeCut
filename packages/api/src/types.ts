import type { CapabilityLookup } from "./capability";
import type { ComponentType, ReactNode } from "react";
import type { MediaSource } from "./pipelines";
import type { MovementPreset, MovementRange } from "./movement";

// ── Plugin Interface ────────────────────────────────────────────────────

/**
 * i18n resources contributed by a plugin.
 *
 * `namespace` is the plugin's stable identifier used as the message key
 * prefix (`plugin.<id>` by convention). `messages` maps host locales to
 * flat dot-key bags: `{ "params.mode": "Mode", "tab.title": "Panorama" }`.
 * Missing locales fall through the host's fallback chain to `en`.
 *
 * The plugin ships this data with its module, so builds that omit the plugin
 * also omit every corresponding message file.
 */
export interface PluginI18nBundle {
	readonly namespace: string;
	readonly messages: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/**
 * Sample-frames-across-source-time facet for the timeline filmstrip.
 *
 * The host owns the atlas canvas. A sampler contributes two things:
 *
 *   1. `plan(ctx)` — synchronous-ish (may open the file lazily) shape
 *      description: how many frames, source duration, cell aspect ratio.
 *      Host allocates the atlas immediately, so consumers can show a
 *      placeholder+spinner grid before any frame is decoded.
 *
 *   2. `sample(ctx)` — async iterable of one entry per decoded frame.
 *      Host `drawImage`s each entry into the atlas at column
 *      `entry.frameIndex × frameWidthPx` and notifies subscribers. The
 *      iterable MUST honour `ctx.signal`; the host aborts on eviction.
 *
 * Selection is first-match-wins: the host iterates registered plugins in
 * registration order and picks the first `claims({ asset }) === true`.
 * If none match, the default sampler runs.
 *
 * This split lets the UI render the strip PROGRESSIVELY — the old
 * "await full atlas" API blocked filmstrip visibility for the entire
 * decode duration (measured 10s on a 150s clip), which the user
 * experienced as "the timeline is broken".
 */
export interface AssetThumbnailSampler {
	claims(ctx: { asset: Record<string, unknown> }): boolean;
	plan(ctx: AssetThumbnailPlanContext): Promise<AssetThumbnailPlan>;
	sample(ctx: AssetThumbnailSampleContext): AsyncIterable<AssetThumbnailFrame>;
	/**
	 * Release sampler-owned persistent state. The Worker stream owns and releases
	 * its compositor namespace and decoder/gyro sessions separately.
	 */
	dispose?(): void;
}

export interface AssetThumbnailPlanContext {
	readonly asset: Record<string, unknown>;
	readonly source: MediaSource;
	/** Host's requested frame count. Sampler MAY output fewer if the source is short. */
	readonly targetFrameCount: number;
	/** Atlas-internal pixel height for each cell. Cell width is sampler-owned. */
	readonly frameHeight: number;
	readonly context: AssetThumbnailSamplerContext;
	readonly signal: AbortSignal;
}

export interface AssetThumbnailPlan {
	readonly frameCount: number;
	/** Cell width inside the atlas image (px). Cell height = plan ctx's `frameHeight`. */
	readonly frameWidthPx: number;
	/** Display aspect ratio the host uses to size on-screen cells. */
	readonly frameAspectRatio: number;
	/** Source duration the atlas linearly represents (seconds). */
	readonly sourceDurationSec: number;
}

export interface AssetThumbnailSampleContext extends AssetThumbnailPlanContext {
	readonly plan: AssetThumbnailPlan;
	/** Original plan indices requested for a resumed strip. Omitted for a full build. */
	readonly sampleIndices?: readonly number[];
}

/** One owned decoded frame. The sampler closes it after its yield resumes or ends. */
export interface AssetThumbnailFrame {
	readonly frameIndex: number;
	/**
	 * Paint this frame at (`dx`, `dy`) covering (`dWidth` × `dHeight`).
	 * MUST be called synchronously before requesting the next iterator entry.
	 */
	paint(
		ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
		dx: number,
		dy: number,
		dWidth: number,
		dHeight: number,
	): void;
	/** The host may release immediately after paint; this hook must be idempotent. */
	readonly close?: () => void;
}
/** Independent thumbnail source; every sample is a keyframe at/before the request. */
export interface AssetThumbnailVideoSource {
	readonly durationSec: number;
	readonly trackCount: number;
	getSample(
		trackIndex: number,
		timeSecs: number,
	): Promise<AssetThumbnailVideoSample | null>;
	close(): void | Promise<void>;
}

/** Timestamp is the decoded picture's source PTS in seconds, never the requested seek time. */
export interface AssetThumbnailVideoSample {
	readonly timestamp: number;
	draw(
		ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
		dx: number,
		dy: number,
		dWidth: number,
		dHeight: number,
	): void;
	close(): void;
}

/**
 * Worker capabilities injected into a sampler. Hosts schedule background work
 * through `yieldToPreview`; samplers check it between initialization, decode and
 * GPU operations. `renderIndependent` uses the owning stream's GPU namespace
 * and returns an owned bitmap which the sampler must close after painting.
 */
export interface AssetThumbnailSamplerContext {
	readonly yieldToPreview?: () => Promise<void>;
	/**
	 * Reserve transient pixels until the returned release runs. A full-size
	 * decoded sample uses the single decoded-frame slot until downsampling.
	 */
	readonly reservePixelBytes?: (
		bytes: number,
		kind?: "decoded-frame",
	) => () => void;
	readonly openVideoSource?: (
		source: MediaSource,
	) => Promise<AssetThumbnailVideoSource>;
	readonly renderIndependent?: (options: {
		readonly frame: Record<string, unknown>;
		readonly textures: readonly Record<string, unknown>[];
	}) => Promise<CanvasImageSource | null>;
	readonly prepareStabilization?: (
		assetId: string,
		asset: Readonly<Record<string, unknown>>,
		timestampUs?: number,
	) => Promise<void>;
	readonly getStabilizationCorrection?: (options: {
		readonly assetId: string;
		readonly timestampUs: number;
		readonly sourceDevice?: string;
		readonly targetBasis?: readonly [number, number, number, number];
	}) => readonly [number, number, number, number] | undefined;
}

/**
 * Thrown by a sampler when required host capability (typically a GPU
 * compositor) is not yet initialised. The host catches this, evicts the
 * failed entry from the cache without recording an error, and the next
 * `getStrip` call re-attempts.
 */
export class SamplerNotReadyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SamplerNotReadyError";
	}
}

export interface MediaDetectionInfo {
	id: string;
	width: number;
	height: number;
	duration?: number;
	mediaType: "image" | "video" | "audio";
	file?: File;
}

export interface PropertyTabContext {
	/** Host layout when resolving entries for the property rail. */
	readonly layout?: "desktop" | "mobile";
	elementType: string;
	element: {
		id: string;
		params: Record<string, unknown>;
		animations?: Record<string, unknown>;
		startTime: number;
		duration: number;
		trimStart: number;
	};
	mediaAsset?: Record<string, unknown>;
	/** Absolute timeline ticks -> absolute source ticks, including trim and retime; clamped to the visible clip. */
	readonly sourceTimeAtTimeline: (timelineTicks: number) => number;
}

/**
 * Audio source replacement hook. Symmetric to `SceneBuilderFacet`: lets a
 * plugin take over the full audio decode/DSP for a given clip, returning a
 * finished stereo (or mono) `AudioBuffer`. The host (AudioManager + export
 * path) treats the returned buffer identically to its own decoded output —
 * gain automation, limiter, master bus all apply after.
 *
 * The facet contract itself carries **no** ambisonic / panorama / spatial
 * semantics. plugin-panorama is the first consumer today; future TTS,
 * procedural-synth, or voice-transform plugins will use the same hook.
 * Selection is first-match-wins: the host dispatches the `audio.source`
 * injection point in registration order and stops at the first replacement.
 */
export interface AudioSourceHandler {
	resolveSource(ctx: AudioSourceContext): AudioSourceReplacement | undefined;
	dispose?(): void;
}

export interface AudioSourceContext {
	readonly element: {
		readonly id: string;
		readonly params: Record<string, unknown>;
		readonly animations?: Record<string, unknown>;
		readonly movements?: readonly unknown[];
		readonly startTime: number;
		readonly duration: number;
		readonly trimStart: number;
		readonly trimEnd: number;
		readonly retime?: unknown;
	};
	readonly mediaAsset: Record<string, unknown> | null;
	/** Explicit media source; plugins must handle only the variants they support. */
	readonly source: MediaSource;
	/** Target sample rate matching the host `AudioContext`. */
	readonly targetSampleRate: number;
	/** Absolute source ticks -> clip-local ticks through the host's canonical retime map. */
	readonly clipTimeAtSource: (sourceTicks: number) => number;
	/**
	 * Transform a source-domain range into its matching clip-domain range.
	 * All range fields are seconds. `sourceBufferStart` is the absolute source
	 * time represented by buffer frame zero; `clipStart` is clip-local time.
	 */
	readonly retimeAudioBuffer: (
		source: AudioBuffer,
		range?: AudioSourceRenderRange,
	) => Promise<AudioBuffer>;
	readonly resolveParam: (
		propertyPath: string,
		localTime: number,
		fallback: number,
	) => number;
}

/** A clip-local output range. Units are seconds, not timeline ticks. */
export interface AudioSourceRenderRange {
	readonly clipStart: number;
	readonly clipDuration: number;
	/** Absolute source seconds represented by buffer frame zero. */
	readonly sourceBufferStart: number;
	/** Absolute source seconds immediately after the requested source span. */
	readonly sourceBufferEnd: number;
}

export interface AudioSourceReplacement {
	/**
	 * Produce a clip-domain buffer for `range`. Omitting it intentionally
	 * requests the legacy complete clip. Returned frame zero is `clipStart`.
	 */
	renderPrepared(range?: AudioSourceRenderRange): Promise<AudioBuffer>;
	/**
	 * Cache key covering every input that affects the output. Host does
	 * string equality; the plugin controls invalidation semantics (change
	 * a prefix to force a full refresh).
	 */
	readonly cacheKey: string;
}

/** Lightweight skill definition a plugin can export without depending on agent-engine. */
export interface PluginAgentSkill {
	readonly id: string;
	readonly name: string;
	readonly description: string;
	readonly toolRefs?: readonly string[];
	readonly promptLayers?: ReadonlyArray<{
		readonly id: string;
		readonly content: string;
		readonly priority: number;
	}>;
	/** Tool factory descriptors — the host provides context and registers them. */
	readonly toolFactories?: ReadonlyArray<PluginToolFactory>;
}

export interface PluginToolAnnotations {
	readonly readOnly?: boolean;
	readonly destructive?: boolean;
	readonly idempotent?: boolean;
	readonly requiresApproval?: boolean;
	readonly executionMode?: "serial" | "parallel";
}

export interface PluginToolFactory {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	/** Execution policy for the agent runtime scheduler and approval gate. */
	readonly annotations?: PluginToolAnnotations;
	/** Host UI capability only; never persisted as durable result metadata. */
	readonly hostUndoable?: boolean;
	execute(
		args: Record<string, unknown>,
		host: PluginToolHost,
	): Promise<PluginToolResult>;
}

export interface PluginToolHost {
	/** Current output width / height, for shared camera authoring constraints. */
	getOutputAspect(): number;
	/** Update element params — same as editor.timeline.updateElements. */
	updateElements(updates: {
		updates: Array<{
			trackId: string;
			elementId: string;
			patch: Record<string, unknown>;
		}>;
	}): Promise<void>;
	/** Resolve an element by fuzzy ID/name. */
	resolveElement(query: string): {
		element: { id: string; params: Record<string, unknown> };
		track: { id: string };
	} | null;
	/** Apply a canonical movement preset through the host's undoable timeline command. */
	applyMovementPreset(input: {
		trackId: string;
		elementId: string;
		preset: MovementPreset;
		startTime: number;
	}): Promise<MovementRange>;
	/** Get the media asset linked to an element, if any. */
	getMediaAsset(elementId: string): Record<string, unknown> | null;
	/**
	 * Whether the transport is currently playing. Plugin tools that write into
	 * element state should call `pausePlayback()` first when this is true — the
	 * running renderer reads the same params each frame and mutations mid-play
	 * cause visible jitter + ill-defined keyframe timing for `localTime`-based
	 * writes. Explicit-time keyframe writes (`upsert_keyframe` / `batch_keyframes`)
	 * are exempt.
	 */
	getIsPlaying(): boolean;
	/**
	 * Pause the transport if playing. Safe to call unconditionally — no-op when
	 * already paused. Returns `true` if a pause was actually issued, so the tool
	 * can surface the transition in its user-facing message.
	 */
	pausePlayback(): boolean;
}

export interface PluginToolResult {
	success: boolean;
	message: string;
	data?: Record<string, unknown>;
	undoable?: boolean;
}

// ── Plugin-side types (lightweight versions of host types) ──────────────

export interface PluginParamDefinition {
	key: string;
	label: string;
	type: "number" | "select" | "boolean" | "color";
	default: unknown;
	min?: number;
	max?: number;
	step?: number;
	keyframable?: boolean;
	options?: Array<{ value: string; label: string }>;
}

export interface PluginPropertyTab {
	id: string;
	label: string;
	icon: ReactNode;
	content: (props: { trackId: string }) => ReactNode;
}

/** A localized tab contributed to the host media inspector region. */
export interface MediaInspectorTab {
	readonly id: string;
	readonly label: string;
	readonly content: ReactNode;
}

// ── PluginUI: host-injected UI primitives ───────────────────────────────

export interface PluginUI {
	Section: ComponentType<{
		collapsible?: boolean;
		sectionKey?: string;
		children: ReactNode;
	}>;
	SectionHeader: ComponentType<{ children: ReactNode }>;
	SectionTitle: ComponentType<{ children: ReactNode }>;
	SectionContent: ComponentType<{ children: ReactNode }>;
	SectionFields: ComponentType<{ children: ReactNode }>;
	SectionField: ComponentType<{
		label: string;
		beforeLabel?: ReactNode;
		children: ReactNode;
	}>;
	NumberField: ComponentType<{
		value: string;
		suffix?: string;
		scrubClamp?: { min: number; max: number };
		disabled?: boolean;
		onFocus?: () => void;
		onChange?: (e: { target: { value: string } }) => void;
		onBlur?: () => void;
		onScrub?: (value: number) => void;
		onScrubEnd?: () => void;
		onReset?: () => void;
		isDefault?: boolean;
	}>;
	Slider: ComponentType<{
		min: number;
		max: number;
		step?: number;
		value: number[];
		disabled?: boolean;
		onValueChange?: (value: number[]) => void;
		onValueCommit?: (value: number[]) => void;
		onPointerUp?: () => void;
	}>;
	Switch: ComponentType<{
		checked?: boolean;
		onCheckedChange?: (checked: boolean) => void;
		disabled?: boolean;
	}>;
	Select: ComponentType<{
		value: string;
		disabled?: boolean;
		onValueChange?: (value: string) => void;
		children: ReactNode;
	}>;
	SelectTrigger: ComponentType<{ className?: string; children: ReactNode }>;
	SelectValue: ComponentType<{ placeholder?: string }>;
	SelectContent: ComponentType<{ children: ReactNode }>;
	SelectItem: ComponentType<{
		value: string;
		disabled?: boolean;
		children: ReactNode;
	}>;
	KeyframeToggle: ComponentType<{
		isActive: boolean;
		isDisabled?: boolean;
		title: string;
		onToggle: () => void;
	}>;
	/**
	 * Absolute-value ruler for signed, unbounded angle channels.
	 *
	 * `value` is passed through verbatim to the animation channel — no
	 * wrap, no clamp. Downstream shaders/audio take the value modulo their
	 * physical period, so a `pan = 720°` end key produces a clean two-turn
	 * animation while a `pan = 90°` key is a plain 90° pan. `turnDegrees`
	 * is that physical period (360 for pan/roll, 180 for tilt) and drives
	 * the ±one-turn quick-jump buttons flanking the ruler.
	 */
	AngleWheel: ComponentType<{
		value: number;
		turnDegrees: number;
		step?: number;
		pixelsPerDegree?: number;
		snapDegrees?: number;
		disabled?: boolean;
		isKeyframedAtTime?: boolean;
		isDefault?: boolean;
		onPreview: (value: number) => void;
		onCommit: (value: number) => void;
	}>;
}

// ── PluginEditorAPI: host-injected editor operations ────────────────────

export interface CameraViewDirection {
	/** Clockwise radians in a gravity-aligned reference, before geographic calibration. */
	readonly headingRad: number | null;
	readonly originHeadingRad: number | null;
	readonly fovDeg: number;
	readonly sourceTimeUs: number;
	readonly projection: "erp" | "little-planet" | "avm";
}

export interface PluginEditorAPI {
	/**
	 * Optional host service for online panorama calibration. Plugin UI stays
	 * absent on hosts without this bridge.
	 */
	onlineCalibration?: {
		subscribe(listener: () => void): () => void;
		getState(): OnlineCalibrationUiState;
		getAvailability(elementId: string): { enabled: boolean; reason?: string };
		start(elementId: string): Promise<void>;
		reset(mediaId: string): Promise<void>;
		cancel(): void;
	};
	/**
	 * Rendered output-camera direction for a panoramic video element, in the
	 * gyro reference. `referenceSourceTimeUs` selects the origin sample used
	 * for north calibration (defaults to source time zero).
	 */
	getCameraViewDirection?(
		context: PropertyTabContext,
		timelineTicks: number,
		referenceSourceTimeUs?: number,
	): CameraViewDirection | null;
	/** Fires when the renderer records a newly presented source frame. */
	subscribeCameraView?(listener: () => void): () => void;
	project: {
		getProviderSelection(capability: string): string | undefined;
		getOutputAspect(): number;
		subscribe(listener: () => void): () => void;
	};
	timeline: {
		/** Capture a selected clip for an asynchronous property edit. Recheck before dispatch. */
		captureSelectedElementEdit?(args: { trackId: string; elementId: string }): {
			params: Record<string, unknown>;
			isCurrent(): boolean;
			mergeParams(
				params: Record<string, number | string | boolean>,
				signal: AbortSignal,
			): Promise<boolean>;
		} | null;
		/** Session-owned automatic zoom path, shared by panel buttons and canvas wheel. */
		zoomPanoramaCamera(args: {
			elementId: string;
			fov: number;
			distortion: number;
			delta: number;
			capturedTime: number;
		}): { fov: number; distortion: number };
		resetPanoramaZoomCurve(args: { elementId: string }): void;
		/** Hold a provider inspection on the paused Worker preview only. */
		holdPanoramaInspection?(args: {
			elementId: string;
			mode: string;
		}): () => void;
		getPanoramaPreviewOverride(args: {
			elementId: string;
		}): Partial<
			Record<"pan" | "tilt" | "roll" | "fov" | "distortion", number>
		> | null;
		subscribe(listener: () => void): () => void;
		clearPanoramaPreviewOverride(args: { elementId: string }): void;
		updateElements(args: {
			updates: Array<{
				trackId: string;
				elementId: string;
				patch: { params: Record<string, unknown> };
			}>;
		}): void;
		/** Commit registered property intents atomically through the active Session. */
		setTimelinePropertyValues(args: {
			values: Array<{
				trackId: string;
				elementId: string;
				propertyPath: string;
				value: number | string | boolean;
				/** Absolute timeline ticks (120 kHz), captured before the interaction changes playback. */
				capturedTime: number;
				/** Opt-in exact-f64 numeric hint (protocol 1.21.0). */
				precision?: "continuous";
				/** Stable requested identity; the host allocates one when omitted. */
				keyframeId?: string;
			}>;
		}): void;
		previewElements(args: {
			updates: Array<{
				trackId: string;
				elementId: string;
				updates: { params: Record<string, unknown> };
			}>;
		}): void;
		/**
		 * Preview a transient element patch owned by a semantic animation
		 * intent. Every update must pair with an intent carrying the same
		 * `trackId`/`elementId` and a stable `gestureToken`; the pair commits
		 * atomically through `commitPreview()`. Prefer this over
		 * `previewElements` for keyframable properties: the legacy overlay has
		 * no intent to commit, so it can outlive the gesture and shadow
		 * canonical params.
		 */
		previewAnimationIntents(args: {
			updates: Array<{
				trackId: string;
				elementId: string;
				updates: { params: Record<string, unknown> };
			}>;
			intents: Array<{
				kind: "animation";
				action: "property-value";
				trackId: string;
				elementId: string;
				propertyPath: string;
				/** Absolute timeline ticks (120 kHz), captured before previewing. */
				capturedTime: number;
				value: number | string | boolean;
				/**
				 * Opt-in numeric execution hint (protocol 1.21.0). `"continuous"`
				 * persists the finite f64 exactly instead of snapping it to the
				 * descriptor step, for continuous gestures such as camera poses.
				 */
				precision?: "continuous";
				/** Stable requested identity; the host allocates one when omitted. */
				keyframeId?: string;
				gestureToken: string;
			}>;
		}): void;
		commitPreview(): void | Promise<void>;
		/**
		 * Drop uncommitted previews owned by one element without touching
		 * other controls' gestures or in-flight commits.
		 */
		discardPreviewForElement(args: { elementId: string }): void;
		upsertKeyframes(args: {
			keyframes: Array<{
				trackId: string;
				elementId: string;
				propertyPath: string;
				time: number;
				value: number | string | boolean;
				interpolation?: string;
			}>;
		}): void;
		removeKeyframes(args: {
			keyframes: Array<{
				trackId: string;
				elementId: string;
				propertyPath: string;
				keyframeId: string;
			}>;
		}): void;
	};
	/**
	 * Motion-tracking bridge. Bake pending in-memory tracking results (produced
	 * by the tracking-handles preview loop) into element keyframes for the
	 * `tracking.result.{x, y, scale, rotation}` channels. Host implements this
	 * because the accumulated per-frame results live in `apps/web`'s tracking
	 * store, out of reach of plugin sandbox. Returns the count of keyframes
	 * written; zero if there is no data (e.g. user has not played back yet).
	 */
	tracking: {
		bakeToKeyframes(args: {
			trackId: string;
			elementId: string;
			applyMode: "position" | "scale" | "rotation" | "all";
		}): { keyframesWritten: number; skipped: string[] };
		/**
		 * Wipe all tracking artifacts for this element:
		 * - Removes every keyframe on `tracking.result.{x, y, scale, rotation}`.
		 * - Clears the in-memory `resultsByMarker` history so overlays stop
		 *   rendering stale positions and future Bake starts empty.
		 *
		 * The plugin still owns the marker/region lists (they live in the
		 * element params and the plugin controls that). Caller should clear
		 * those separately via `updateElements` if desired — Clear All in
		 * the tracking UI does both.
		 *
		 * Returns the count of keyframes removed for the caller's log.
		 */
		clearTrackingData(args: { trackId: string; elementId: string }): {
			keyframesRemoved: number;
		};
	};
	playback: {
		getCurrentTime(): number;
		/**
		 * Whether the transport is currently playing. Reactive across the play/pause
		 * flip: the properties panel re-renders through `useEditor` (subscribed to
		 * `PlaybackManager.subscribe`), so plugin components read a fresh value on
		 * each transition. Not reactive to per-frame playhead ticks — use `onUpdate`
		 * for those.
		 */
		getIsPlaying(): boolean;
		/**
		 * Subscribe to per-frame playback tick updates. Fires from
		 * `PlaybackManager.notifyUpdate` at rAF cadence while playing.
		 * Return value is an unsubscribe fn.
		 */
		onUpdate(listener: (time: number) => void): () => void;
		/**
		 * Subscribe to explicit seeks (scrubbing / API-driven jumps).
		 * Fires from `PlaybackManager.notifySeek`, independently of
		 * `onUpdate`. Return value is an unsubscribe fn.
		 */
		onSeek(listener: (time: number) => void): () => void;
		/**
		 * Subscribe to non-tick playback-state changes: play/pause flips,
		 * mute/volume changes, scrubbing toggles. Fires from
		 * `PlaybackManager.notify` (NOT per-frame). Plugin tabs use this to
		 * keep `getIsPlaying()`-derived UI state (e.g. `isLocked`) in sync
		 * with the transport across pause↔play transitions, which
		 * `onUpdate`/`onSeek` alone cannot catch. Return value is an
		 * unsubscribe fn.
		 */
		subscribe(listener: () => void): () => void;
		/**
		 * Pause the transport if it is currently playing; returns whether a pause
		 * was actually performed. Lets a plugin hold the transport while it runs a
		 * long recompute (e.g. causal restabilization) and restore playback after.
		 */
		pauseIfPlaying(): boolean;
		/**
		 * Resume playback. Callers must only resume when they performed the
		 * matching pauseIfPlaying() themselves (ownership is caller-tracked).
		 */
		resume(): void;
	};
	animation: {
		getElementLocalTime(args: {
			timelineTime: number;
			elementStartTime: number;
			elementDuration: number;
		}): number;
		resolveValueAtTime(args: {
			movements?: readonly MovementRange[];
			animations: Record<string, unknown> | undefined;
			propertyPath: string;
			localTime: number;
			fallbackValue: number;
		}): number;
		resolveDiscreteValueAtTime(args: {
			movements?: readonly MovementRange[];
			propertyPath: string;
			localTime: number;
			fallbackValue: string | boolean | number;
		}): string | boolean | number;
		hasKeyframesForPath(args: {
			animations: Record<string, unknown> | undefined;
			propertyPath: string;
		}): boolean;
		getKeyframeAtTime(args: {
			animations: Record<string, unknown> | undefined;
			propertyPath: string;
			time: number;
		}): { id: string } | null;
	};
}
export interface PluginHost {
	editor: PluginEditorAPI;
	ui: PluginUI;
	capabilities: CapabilityLookup;
	/**
	 * Host-provided translator. Plugins should pass keys they registered
	 * through their own `i18n` bundle (namespace `plugin.<id>.*`); any
	 * unrecognised key is returned verbatim, so it doubles as a safe
	 * fallback for legacy hard-coded strings during migration.
	 */
	t(key: string, values?: Record<string, unknown>): string;
	/**
	 * Current UI locale, useful for plugin-side conditional rendering
	 * (e.g. locale-specific images). Tracks the host formatter's locale.
	 */
	locale: string;
}

export interface OnlineCalibrationUiState {
	readonly status:
		| "idle"
		| "running"
		| "applying"
		| "restoring"
		| "stopping"
		| "success"
		| "diagnostic"
		| "failed"
		| "cancelled"
		| "reset";
	readonly mediaId?: string;
	readonly progress: number;
	readonly message?: string;
	readonly error?: string;
}
