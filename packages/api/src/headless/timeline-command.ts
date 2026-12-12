/**
 * TimelineEditCommand — the versioned, data-only wire protocol every
 * timeline edit entry point (Web UI commit, built-in agent tools, CLI
 * serve) must speak (docs/rimecut-cli-for-agent.md §2.3, Task 0.2).
 *
 * Rules frozen with v1.0.0:
 *   - `kind` is a stable wire tag; additive new kinds bump
 *     TIMELINE_COMMAND_PROTOCOL_VERSION minor, breaking payload or
 *     envelope changes bump major.
 *   - `commandId` is the idempotency key: replaying an applied id
 *     returns the cached result without bumping revision (Task 0.3).
 *   - `expectedRevision` is the optimistic-concurrency precondition;
 *     stale → `project-revision-stale`, document unchanged.
 *   - `sceneId` is always explicit — no implicit "current scene".
 *   - All times are timeline ticks (120 kHz); all fields data-only and
 *     structuredClone-safe.
 *   - Unknown envelope, payload, and typed nested-spec fields are REJECTED,
 *     so producer drift fails loudly rather than being silently dropped.
 *     Opaque effect/transition params, mask params, and animation values
 *     preserve their JSON data without interpreting application schemas.
 */
import type { EngineError } from "./engine-error";
import type { ProjectPatch } from "./project-command";
import type { ProjectDocument, ProjectRevision } from "./project-document";
import type { ProjectHistoryState } from "./project-transaction";
import { TIMELINE_COMMAND_PROTOCOL_VERSION } from "./versions";
import { canonicalJsonStringify } from "./canonical-json";

export { TIMELINE_COMMAND_PROTOCOL_VERSION };

export const TIMELINE_COMMAND_KINDS = [
	"timeline.insert",
	"timeline.trim",
	"timeline.resize",
	"timeline.move",
	"timeline.split",
	"timeline.delete",
	"timeline.duplicate",
	"timeline.paste",
	"timeline.ripple-delete",
	"timeline.add-track",
	"timeline.remove-track",
	"timeline.set-track-state",
	"timeline.add-bookmark",
	"timeline.edit-bookmark",
	"timeline.set-transition",
	"timeline.remove-transition",
	"timeline.set-effect",
	"timeline.remove-effect",
	"timeline.edit-effect",
	"timeline.set-mask",
	"timeline.remove-mask",
	"timeline.edit-mask",
	"timeline.set-animation",
	"timeline.remove-animation",
	"timeline.set-params",
	"timeline.set-element-state",
	"timeline.toggle-source-audio",
	"timeline.edit-transition",
	"timeline.edit-animation",
	"timeline.edit-retime",
	"timeline.edit-movement",
	"timeline.edit-element",
	"timeline.batch",
] as const;
export type TimelineCommandKind = (typeof TIMELINE_COMMAND_KINDS)[number];

/** Bump only when a payload shape genuinely changes (per-kind minor axis). */
export const TIMELINE_COMMAND_PAYLOAD_VERSION = 1 as const;

/** Param value dialect shared with the SDK element params map. */
export type TimelineParamValue = number | string | boolean;
export type TimelineEditRipple = "close" | "leave";
export type TimelineAnimationTargetKind =
	| "element-param"
	| "graphic-param"
	| "effect-param"
	| "mask-param";
export type TimelineAnimationCodec =
	| "scalar-number-v1"
	| "discrete-boolean-v1"
	| "discrete-string-v1"
	| "linear-rgba-v1";
/**
 * Opt-in execution hint for numeric descriptors. The default keeps the
 * required `step` contract and snaps written values to it; `"continuous"`
 * accepts the finite f64 exactly (min/max still clamp) for values produced by
 * continuous gestures such as the panorama pose solver.
 */
export type TimelineAnimationPrecision = "continuous";
export type TimelineAnimationValue =
	| {
			readonly type: "number";
			readonly defaultValue: number;
			readonly step: number;
			readonly precision?: TimelineAnimationPrecision;
			readonly min?: number;
			readonly max?: number;
	  }
	| { readonly type: "boolean"; readonly defaultValue: boolean }
	| {
			readonly type: "select";
			readonly defaultValue: string;
			readonly options: readonly string[];
	  }
	| {
			readonly type: "text" | "font" | "file" | "color";
			readonly defaultValue: string;
	  };
export interface TimelineAnimationDescriptor {
	readonly version: 1;
	readonly target:
		| {
				readonly kind: "element-param";
				readonly elementType: string;
				readonly paramKey: string;
		  }
		| {
				readonly kind: "graphic-param";
				readonly elementType: string;
				readonly paramKey: string;
				readonly definitionId: string;
		  }
		| {
				readonly kind: "effect-param" | "mask-param";
				readonly elementType: string;
				readonly paramKey: string;
				readonly definitionId: string;
				readonly instanceId: string;
		  };
	readonly codec: TimelineAnimationCodec;
	readonly value: TimelineAnimationValue;
}
export type TimelineCurvePatch = {
	readonly leftHandle?: { readonly dt: number; readonly dv: number } | null;
	readonly rightHandle?: { readonly dt: number; readonly dv: number } | null;
	readonly segmentToNext?: "step" | "linear" | "bezier";
	readonly tangentMode?: "auto" | "aligned" | "broken" | "flat";
};
export type TimelineInterpolation = "linear" | "hold" | "bezier";
export type TimelineAnimationPrimitive = number | string | boolean;
export type TimelineAnimationAction =
	| {
			readonly action: "upsert";
			readonly propertyPath: string;
			readonly descriptor: TimelineAnimationDescriptor;
			readonly time: number;
			readonly value: TimelineAnimationPrimitive;
			readonly keyframeId: string;
			readonly interpolation?: TimelineInterpolation;
	  }
	| {
			readonly action: "remove-keys";
			readonly propertyPath: string;
			readonly descriptor: TimelineAnimationDescriptor;
			readonly keyframeIds: readonly string[];
			readonly sampleTime: number;
			readonly emptyChannelPolicy: "keep-base" | "sample-base";
	  }
	| {
			readonly action: "move-keys";
			readonly propertyPath: string;
			readonly descriptor: TimelineAnimationDescriptor;
			readonly moves: readonly {
				readonly keyframeId: string;
				readonly time: number;
			}[];
	  }
	| {
			readonly action: "curve";
			readonly propertyPath: string;
			readonly descriptor: TimelineAnimationDescriptor;
			readonly componentKey: string;
			readonly keyframeId: string;
			readonly patch: TimelineCurvePatch;
	  }
	| {
			readonly action: "property-value";
			readonly propertyPath: string;
			readonly descriptor: TimelineAnimationDescriptor;
			readonly capturedTime: number;
			readonly value: TimelineAnimationPrimitive;
			readonly keyframeId: string;
	  }
	| {
			readonly action: "clear-path";
			readonly propertyPath: string;
			readonly descriptor: TimelineAnimationDescriptor;
			readonly baseValue?: TimelineAnimationPrimitive;
	  }
	| {
			readonly action: "paste";
			readonly items: readonly TimelineAnimationPasteItem[];
	  };
export type TimelineAnimationPasteItem =
	| {
			readonly propertyPath: string;
			readonly descriptor: TimelineAnimationDescriptor;
			readonly time: number;
			readonly value: TimelineAnimationPrimitive;
			readonly keyframeId: string;
			readonly interpolation?: TimelineInterpolation;
			readonly curvePatches?: readonly {
				readonly componentKey: string;
				readonly patch: TimelineCurvePatch;
			}[];
	  }
	| {
			readonly propertyPath: "retime.speed";
			readonly time: number;
			readonly value: number;
			readonly keyframeId: string;
			readonly interpolation?: TimelineInterpolation;
			readonly sourceTime?: number;
			readonly curvePatches?: readonly {
				readonly componentKey: "value";
				readonly patch: TimelineCurvePatch;
			}[];
	  };
export type TimelineEditAnimationPayload = PayloadBase & {
	readonly sourceTrackId: string;
	readonly elementId: string;
	readonly ripple?: TimelineEditRipple;
} & TimelineAnimationAction;
export type TimelineRetimeAction =
	| {
			readonly action: "set-constant";
			readonly rate: number;
			readonly maintainPitch?: boolean;
	  }
	| { readonly action: "set-pitch"; readonly maintainPitch: boolean }
	| { readonly action: "clear" }
	| {
			readonly action: "upsert-point";
			readonly time: number;
			readonly value: number;
			readonly keyframeId: string;
			readonly interpolation?: TimelineInterpolation;
			readonly sourceTime?: number;
	  }
	| {
			readonly action: "remove-points";
			readonly keyframeIds: readonly string[];
			readonly sampleTime: number;
	  }
	| {
			readonly action: "move-points";
			readonly moves: readonly {
				readonly keyframeId: string;
				readonly time: number;
				readonly sourceTime?: number;
			}[];
	  }
	| {
			readonly action: "curve";
			readonly keyframeId: string;
			readonly patch: TimelineCurvePatch;
			readonly handleTimeDomain: "source" | "clip";
	  };
export type TimelineEditRetimePayload = PayloadBase & {
	readonly sourceTrackId: string;
	readonly elementId: string;
	readonly ripple?: TimelineEditRipple;
} & TimelineRetimeAction;

export type TimelineMovementEasing = readonly [number, number, number, number];
export interface TimelineMovementKey {
	readonly time: number;
	readonly value: number;
	readonly easing?: TimelineMovementEasing;
}
export type TimelineMovementChannel = readonly TimelineMovementKey[];
export interface TimelineMovementPreset {
	readonly id: string;
	readonly label: string;
	readonly duration: number;
	readonly channels: Readonly<Record<string, TimelineMovementChannel>>;
	readonly params: Readonly<Record<string, TimelineParamValue>>;
	readonly relativeChannels?: readonly string[];
}
export type TimelineMovementStartPolicy =
	| "exact"
	| "clamp-to-start"
	| "clamp-to-element";
export type TimelineMovementTimingPolicy =
	| "exact"
	| "move"
	| "resize-left"
	| "resize-right"
	| "nudge";
export type TimelineMovementAction =
	| {
			readonly action: "apply-preset";
			readonly movementId: string;
			readonly startTime: number;
			readonly startPolicy?: TimelineMovementStartPolicy;
			readonly preset: TimelineMovementPreset;
	  }
	| {
			readonly action: "update-range";
			readonly movementId: string;
			readonly startTime?: number;
			readonly duration?: number;
			readonly timingPolicy?: TimelineMovementTimingPolicy;
	  }
	| {
			readonly action: "set-fov-endpoints";
			readonly movementId: string;
			readonly startFov: number;
			readonly endFov: number;
	  }
	| {
			readonly action: "set-channel-curve";
			readonly movementId: string;
			readonly propertyPath: string;
			readonly segmentIndex: number;
			readonly easing: TimelineMovementEasing | null;
	  }
	| {
			readonly action: "set-transition-easing";
			readonly movementId: string;
			readonly easing: TimelineMovementEasing | null;
	  }
	| { readonly action: "remove"; readonly movementId: string };
export type TimelineEditMovementPayload = PayloadBase & {
	readonly sourceTrackId: string;
	readonly elementId: string;
} & TimelineMovementAction;
export type TimelineTextAnimationEasing = readonly [
	number,
	number,
	number,
	number,
];
export type TimelineTextAnimationType =
	| "typewriter"
	| "fade-per-char"
	| "bounce-in"
	| "slide-up"
	| "wave";
export type TimelineTextAnimationExitType =
	| "fade-out"
	| "dissolve"
	| "slide-down";
export type TimelineTextAnimationUnit = "character" | "word" | "line";
export interface TimelineTextAnimationPhase {
	readonly type: string;
	readonly duration: number;
	readonly stagger: number;
	readonly unit: TimelineTextAnimationUnit;
	readonly easing: TimelineTextAnimationEasing;
}
export interface TimelineTextAnimationEntrance
	extends TimelineTextAnimationPhase {
	readonly type: TimelineTextAnimationType;
}
export interface TimelineTextAnimationExit extends TimelineTextAnimationPhase {
	readonly type: TimelineTextAnimationExitType;
}
export interface TimelineTextAnimationConfig {
	readonly entrance?: TimelineTextAnimationEntrance;
	readonly exit?: TimelineTextAnimationExit;
}
export type TimelineEditElementAction =
	| {
			readonly action: "replace-media";
			readonly mediaId: string;
			readonly mediaType: "video" | "image" | "audio";
			readonly trimStart: number;
			readonly trimEnd: number;
			readonly name?: string;
	  }
	| {
			readonly action: "set-template-override";
			readonly targetElementId: string;
			readonly override:
				| null
				| { readonly kind: "text"; readonly value: string }
				| {
						readonly kind: "media";
						readonly mediaId: string;
						readonly trimStart: number;
				  };
	  }
	| {
			readonly action: "set-name";
			readonly name: string;
	  }
	| {
			readonly action: "set-timing";
			readonly startTime?: number;
			readonly duration?: number;
			readonly trimStart?: number;
			readonly trimEnd?: number;
	  }
	| {
			readonly action: "set-text-animation";
			readonly config: TimelineTextAnimationConfig | null;
	  }
	| {
			readonly action: "set-gauge-binding";
			readonly slot: string;
			readonly value: string;
	  }
	| {
			readonly action: "set-gauge-unit-system";
			readonly unitSystem: "metric" | "imperial";
	  };
export type TimelineEditElementPayload = PayloadBase & {
	readonly sourceTrackId: string;
	readonly elementId: string;
} & TimelineEditElementAction;

/**
 * Wire form of an element the protocol may insert. Deliberately the
 * base-element projection of the SDK `TimelineElement` — extra element
 * fields stay host-side until the protocol grows a kind for them.
 */
export interface TimelineElementSpec {
	readonly id: string;
	readonly type: string;
	readonly startTime: number;
	readonly duration: number;
	readonly trimStart: number;
	readonly trimEnd: number;
	readonly params: Readonly<Record<string, TimelineParamValue>>;
	/** v1.1 additive: display name. */
	readonly name?: string;
	/** v1.1 additive: uploaded-media reference (video/image/audio). */
	readonly mediaId?: string;
	/** v1.1 additive: library-media URL (audio library). */
	readonly sourceUrl?: string;
	/** v1.1 additive: source span in ticks (retimable elements). */
	readonly sourceDuration?: number;
}
export interface TimelinePasteElement {
	readonly newElementId: string;
	readonly elementData: Readonly<Record<string, unknown>>;
}

export interface TimelinePasteTrack {
	readonly sourceTrackId: string;
	readonly newTrackId: string;
	readonly trackType: "video" | "audio" | "text" | "graphic" | "effect";
	readonly elements: readonly TimelinePasteElement[];
}

export interface TimelinePastePayload extends PayloadBase {
	readonly time: number;
	readonly tracks: readonly TimelinePasteTrack[];
}

export type TimelineBatchOperation = {
	readonly kind: Exclude<TimelineCommandKind, "timeline.batch">;
	readonly payload: Readonly<Record<string, unknown>>;
};

export interface TimelineBatchPayload extends PayloadBase {
	readonly operations: readonly TimelineBatchOperation[];
	/** Apply ripple once against original and final scene state. */
	readonly ripplePolicy?: "close" | "leave";
	/** Remove empty non-main tracks in the same commit. */
	readonly pruneEmptyTracks?: boolean;
}

interface PayloadBase {
	readonly payloadVersion: typeof TIMELINE_COMMAND_PAYLOAD_VERSION;
}

export type TimelineInsertPlacement =
	| { readonly mode: "explicit"; readonly trackId: string }
	| {
			readonly mode: "auto";
			readonly newTrackId: string;
			readonly trackType?: "video" | "text" | "audio" | "graphic" | "effect";
			readonly insertIndex?: number;
	  };

export interface TimelineInsertMediaMetadata {
	readonly width?: number;
	readonly height?: number;
	readonly fps?: number;
}

export interface TimelineInsertDefaults {
	readonly params?: Readonly<Record<string, TimelineParamValue>>;
	readonly canvasSize?: { readonly width: number; readonly height: number };
}

export interface TimelineInsertPayload extends PayloadBase {
	readonly trackId?: string;
	readonly beforeElementId?: string;
	readonly element: TimelineElementSpec;
	readonly elementData?: Readonly<Record<string, unknown>>;
	readonly placement?: TimelineInsertPlacement;
	readonly mediaMetadata?: TimelineInsertMediaMetadata;
	readonly insertionDefaults?: TimelineInsertDefaults;
}

export interface TimelineTrimPayload extends PayloadBase {
	readonly elementId: string;
	readonly sourceTrackId?: string;
	readonly startTime?: number;
	readonly duration?: number;
	readonly trimStart?: number;
	readonly trimEnd?: number;
	readonly ripplePolicy?: "close" | "leave";
}

export interface TimelineResizePayload extends PayloadBase {
	readonly elements: readonly {
		readonly trackId: string;
		readonly elementId: string;
	}[];
	readonly side: "left" | "right";
	readonly deltaTime: number;
	readonly ripplePolicy?: "close" | "leave";
}

export interface TimelineMovePayload extends PayloadBase {
	readonly elementId: string;
	readonly toTrackId: string;
	/** Optional precondition, checked against the original scene in a batch. */
	readonly sourceTrackId?: string;
	/** Target list position; omitted = append at the end. */
	readonly position?: number;
	/** v1.1 additive: timeline start position after the move (ticks).
	 * Omitted keeps the current startTime (same-track reorder). */
	readonly startTime?: number;
	/** Omitted/`leave` preserves gaps; `close` closes a same-track freed span. */
	readonly ripplePolicy?: "close" | "leave";
}

export interface TimelineSplitPayload extends PayloadBase {
	readonly elementId: string;
	readonly splitAtTime: number;
	readonly sourceTrackId?: string;
	readonly rightElementId?: string;
	readonly retainSide?: "both" | "left" | "right";
}

export interface TimelineDeletePayload extends PayloadBase {
	readonly elementId: string;
	readonly sourceTrackId?: string;
	readonly removeConnectedTransitions?: boolean;
}

/** Explicit host-allocated identities for native semantic duplication. */
export interface TimelineDuplicatePayload extends PayloadBase {
	readonly tracks: readonly {
		readonly sourceTrackId: string;
		readonly newTrackId: string;
		readonly elements: readonly {
			readonly elementId: string;
			readonly newElementId: string;
		}[];
	}[];
}

export interface TimelineRippleDeletePayload extends PayloadBase {
	readonly elementId: string;
	/** `close` shifts later elements back by the deleted span; `leave` keeps gaps. */
	readonly gapPolicy: "close" | "leave";
	readonly sourceTrackId?: string;
	readonly removeConnectedTransitions?: boolean;
}

/** Gesture-coalescing metadata (envelope-level, Task 2.1): edits
 * sharing a mergeKey collapse into one undo entry. Not command
 * semantics — the strict payload whitelist is unchanged. */
export interface TimelineEditEnvelopeExtras {
	readonly mergeKey?: string;
	/** Omitted records one history unit; false commits without adding an undo entry. */
	readonly recordHistory?: boolean;
}

export interface TimelineAddTrackPayload extends PayloadBase {
	/** Track type; `video` creates an overlay video track. */
	readonly type: "video" | "text" | "audio" | "graphic" | "effect";
	readonly trackId: string;
	readonly name?: string;
	/** Global display insertion index: overlay, main, audio. Omitted appends. */
	readonly displayIndex?: number;
	/** Opt into canonical type-specific naming, placement, and state defaults. */
	readonly placement?: "default";
}

export interface TimelineRemoveTrackPayload extends PayloadBase {
	readonly trackId: string;
}

/** Explicit track flags; at least one state field must be supplied. */
export interface TimelineSetTrackStatePayload extends PayloadBase {
	readonly trackId: string;
	readonly muted?: boolean;
	readonly hidden?: boolean;
}

export interface TimelineAddBookmarkPayload extends PayloadBase {
	/** Bookmark time in ticks (unique per scene). */
	readonly time: number;
	readonly label?: string;
}

export interface TimelineBookmarkUpdates {
	readonly note?: string | null;
	readonly color?: string | null;
	readonly duration?: number | null;
}

export interface TimelineEditBookmarkPayload extends PayloadBase {
	readonly action: "toggle" | "remove" | "update" | "move";
	readonly time: number;
	readonly snapToFrame?: boolean;
	readonly toTime?: number;
	readonly updates?: TimelineBookmarkUpdates;
}

/** Transition body (v1.2): id/type/duration/params/enabled. */
export interface TransitionSpec {
	readonly id: string;
	readonly type: string;
	readonly duration: number;
	readonly params?: Readonly<Record<string, unknown>>;
	readonly enabled?: boolean;
}

export interface TimelineSetTransitionPayload extends PayloadBase {
	readonly elementAId: string;
	readonly elementBId: string;
	readonly transition: TransitionSpec;
}

export interface TimelineRemoveTransitionPayload extends PayloadBase {
	readonly elementAId: string;
	readonly elementBId: string;
}

export type TimelineTransitionJson =
	| null
	| boolean
	| number
	| string
	| readonly TimelineTransitionJson[]
	| { readonly [key: string]: TimelineTransitionJson };
export type TimelineTransitionTarget =
	| {
			readonly mode: "exact";
			readonly sourceTrackId: string;
			readonly transitionId: string;
	  }
	| { readonly mode: "first-match"; readonly query: string };
export type TimelineTransitionSelection = readonly {
	readonly trackId: string;
	readonly elementId: string;
}[];
export type TimelineTransitionDurationPolicy = "direct" | "properties" | "drag";
export type TimelineTransitionEditAction =
	| "add"
	| "apply"
	| "change-type"
	| "set-duration"
	| "set-params"
	| "remove";
type TransitionEditBase = PayloadBase & {
	readonly action: TimelineTransitionEditAction;
};
export type TimelineEditTransitionPayload = TransitionEditBase &
	(
		| {
				readonly action: "add";
				readonly sourceTrackId: string;
				readonly elementAId: string;
				readonly elementBId: string;
				readonly transitionId: string;
				readonly type: string;
				readonly params: Readonly<Record<string, TimelineTransitionJson>>;
				readonly duration: number;
		  }
		| {
				readonly action: "apply";
				readonly transitionId: string;
				readonly type: string;
				readonly params: Readonly<Record<string, TimelineTransitionJson>>;
				readonly duration: number;
				readonly selection: TimelineTransitionSelection;
				readonly playheadTime: number;
				readonly existingPolicy: "change-type" | "reject-different";
		  }
		| {
				readonly action: "change-type";
				readonly target: TimelineTransitionTarget;
				readonly type: string;
				readonly params: Readonly<Record<string, TimelineTransitionJson>>;
		  }
		| {
				readonly action: "set-duration";
				readonly target: TimelineTransitionTarget;
				readonly duration: number;
				readonly policy: TimelineTransitionDurationPolicy;
		  }
		| {
				readonly action: "set-params";
				readonly target: TimelineTransitionTarget;
				readonly params: Readonly<Record<string, TimelineTransitionJson>>;
		  }
		| { readonly action: "remove"; readonly target: TimelineTransitionTarget }
	);

/** Element-scoped effect body (v1.2). */
export interface EffectSpec {
	readonly id: string;
	readonly type: string;
	readonly params?: Readonly<Record<string, unknown>>;
	readonly enabled?: boolean;
}

/** Element-scoped mask body (v1.2); geometry is opaque passthrough. */
export interface MaskSpec {
	readonly id: string;
	readonly type: string;
	readonly params?: unknown;
}

export type TimelineEffectEditAction =
	| "add"
	| "remove"
	| "params"
	| "set-enabled"
	| "reorder"
	| "replace-list";
export type TimelineEffectJson =
	| null
	| boolean
	| number
	| string
	| readonly TimelineEffectJson[]
	| { readonly [key: string]: TimelineEffectJson };
export interface TimelinePortableEffect {
	readonly [key: string]: TimelineEffectJson;
	readonly id: string;
	readonly type: string;
	readonly enabled: boolean;
	readonly params: Readonly<Record<string, TimelineParamValue>>;
}
type EffectIntentBase = PayloadBase & {
	readonly elementId: string;
	readonly sourceTrackId: string;
};
export type TimelineEditEffectPayload = EffectIntentBase &
	(
		| { readonly action: "add"; readonly effect: TimelinePortableEffect }
		| { readonly action: "remove"; readonly effectId: string }
		| {
				readonly action: "params";
				readonly effectId: string;
				readonly params: Readonly<Record<string, TimelineParamValue>>;
		  }
		| {
				readonly action: "set-enabled";
				readonly effectId: string;
				readonly enabled: boolean;
		  }
		| {
				readonly action: "reorder";
				readonly fromIndex: number;
				readonly toIndex: number;
		  }
		| {
				readonly action: "replace-list";
				readonly effects: readonly TimelinePortableEffect[];
		  }
	);

/** Portable mask bodies retain nested point arrays and future JSON metadata. */
export type TimelineMaskJson = TimelineEffectJson;
export interface TimelinePortableMask {
	readonly [key: string]: TimelineMaskJson;
	readonly id: string;
	readonly type: string;
	readonly params: Readonly<Record<string, TimelineMaskJson>>;
}
export type TimelineMaskEditAction =
	| "replace-list"
	| "remove"
	| "set-inverted"
	| "params"
	| "delete-points"
	| "insert-point"
	| "append-point";
type MaskIntentBase = PayloadBase & {
	readonly elementId: string;
	readonly sourceTrackId: string;
};
type MaskPointIntent = {
	readonly maskId: string;
	readonly pointId: string;
	readonly canvasPoint: { readonly x: number; readonly y: number };
	readonly bounds: {
		readonly cx: number;
		readonly cy: number;
		readonly width: number;
		readonly height: number;
		readonly rotation: number;
	};
	readonly localTime: number;
};
export type TimelineEditMaskPayload = MaskIntentBase &
	(
		| {
				readonly action: "replace-list";
				readonly masks: readonly TimelinePortableMask[];
		  }
		| { readonly action: "remove"; readonly maskId: string }
		| {
				readonly action: "set-inverted";
				readonly maskId: string;
				readonly inverted: boolean;
		  }
		| {
				readonly action: "params";
				readonly maskId: string;
				readonly params: Readonly<Record<string, TimelineMaskJson>>;
				readonly localTime: number;
				readonly keyframeIds?: Readonly<Record<string, string>>;
		  }
		| {
				readonly action: "delete-points";
				readonly maskId: string;
				readonly pointIds: readonly string[];
		  }
		| ({
				readonly action: "insert-point";
				readonly segmentIndex: number;
		  } & MaskPointIntent &
				(
					| {
							readonly segmentStartPointId: string;
							readonly segmentEndPointId: string;
					  }
					| {
							readonly segmentStartPointId?: never;
							readonly segmentEndPointId?: never;
					  }
				))
		| ({ readonly action: "append-point" } & MaskPointIntent)
	);
export interface TimelineSetEffectPayload extends PayloadBase {
	readonly elementId: string;
	readonly effect: EffectSpec;
}

export interface TimelineRemoveEffectPayload extends PayloadBase {
	readonly elementId: string;
	readonly effectId: string;
}

export interface TimelineSetMaskPayload extends PayloadBase {
	readonly elementId: string;
	readonly mask: MaskSpec;
}

export interface TimelineRemoveMaskPayload extends PayloadBase {
	readonly elementId: string;
	readonly maskId: string;
}

/**
 * Animation channel replacement (v1.2): `propertyPath` addresses one
 * channel in the element's `animations` map; `keyframes` is the full
 * replacement array (UI keyframe shapes pass through opaquely — curve
 * evaluation stays with the host, mirroring the SDK's transparent
 * ElementAnimations).
 */
export interface TimelineSetAnimationPayload extends PayloadBase {
	readonly elementId: string;
	readonly propertyPath: string;
	readonly keyframes: readonly unknown[];
}

export interface TimelineRemoveAnimationPayload extends PayloadBase {
	readonly elementId: string;
	readonly propertyPath: string;
}

/** Params patch (v1.2): merge into the element's params map; a null
 * value deletes the key (SDK set_param semantics). */
export interface TimelineSetParamsPayload extends PayloadBase {
	readonly elementId: string;
	readonly params: Readonly<Record<string, TimelineParamValue | null>>;
	/** Explicit full-map replacement for property widgets; omitted retains merge. */
	readonly mode?: "merge" | "replace";
	readonly sourceTrackId?: string;
}

/** Explicit element flags; at least one state field must be supplied. */
export interface TimelineSetElementStatePayload extends PayloadBase {
	readonly elementId: string;
	readonly sourceTrackId?: string;
	readonly hidden?: boolean;
	readonly isSourceAudioEnabled?: boolean;
}

/** Atomic source-audio extraction/recovery; Rust owns projection and placement. */
export interface TimelineToggleSourceAudioPayload extends PayloadBase {
	readonly elementId: string;
	readonly sourceTrackId: string;
	readonly audioElementId: string;
	readonly newTrackId: string;
	readonly mediaAvailable: boolean;
	readonly mediaHasAudio?: boolean;
}

export type TimelineEditCommand = TimelineEditCommandBase &
	TimelineEditEnvelopeExtras;

type TimelineEditCommandBase =
	| {
			readonly kind: "timeline.duplicate";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineDuplicatePayload;
	  }
	| {
			readonly kind: "timeline.paste";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelinePastePayload;
	  }
	| {
			readonly kind: "timeline.resize";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineResizePayload;
	  }
	| {
			readonly kind: "timeline.edit-animation";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineEditAnimationPayload;
	  }
	| {
			readonly kind: "timeline.edit-retime";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineEditRetimePayload;
	  }
	| {
			readonly kind: "timeline.edit-movement";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineEditMovementPayload;
	  }
	| {
			readonly kind: "timeline.edit-element";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineEditElementPayload;
	  }
	| {
			readonly kind: "timeline.edit-effect";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineEditEffectPayload;
	  }
	| {
			readonly kind: "timeline.edit-mask";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineEditMaskPayload;
	  }
	| {
			readonly kind: "timeline.insert";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineInsertPayload;
	  }
	| {
			readonly kind: "timeline.trim";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineTrimPayload;
	  }
	| {
			readonly kind: "timeline.move";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineMovePayload;
	  }
	| {
			readonly kind: "timeline.split";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineSplitPayload;
	  }
	| {
			readonly kind: "timeline.delete";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineDeletePayload;
	  }
	| {
			readonly kind: "timeline.ripple-delete";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineRippleDeletePayload;
	  }
	| {
			readonly kind: "timeline.add-track";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineAddTrackPayload;
	  }
	| {
			readonly kind: "timeline.remove-track";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineRemoveTrackPayload;
	  }
	| {
			readonly kind: "timeline.set-track-state";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineSetTrackStatePayload;
	  }
	| {
			readonly kind: "timeline.add-bookmark";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineAddBookmarkPayload;
	  }
	| {
			readonly kind: "timeline.edit-bookmark";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineEditBookmarkPayload;
	  }
	| {
			readonly kind: "timeline.set-transition";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineSetTransitionPayload;
	  }
	| {
			readonly kind: "timeline.remove-transition";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineRemoveTransitionPayload;
	  }
	| {
			readonly kind: "timeline.set-effect";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineSetEffectPayload;
	  }
	| {
			readonly kind: "timeline.remove-effect";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineRemoveEffectPayload;
	  }
	| {
			readonly kind: "timeline.set-mask";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineSetMaskPayload;
	  }
	| {
			readonly kind: "timeline.remove-mask";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineRemoveMaskPayload;
	  }
	| {
			readonly kind: "timeline.set-animation";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineSetAnimationPayload;
	  }
	| {
			readonly kind: "timeline.remove-animation";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineRemoveAnimationPayload;
	  }
	| {
			readonly kind: "timeline.set-params";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineSetParamsPayload;
	  }
	| {
			readonly kind: "timeline.set-element-state";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineSetElementStatePayload;
	  }
	| {
			readonly kind: "timeline.toggle-source-audio";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineToggleSourceAudioPayload;
	  }
	| {
			readonly kind: "timeline.edit-transition";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineEditTransitionPayload;
	  }
	| {
			readonly kind: "timeline.batch";
			readonly commandId: string;
			readonly expectedRevision: ProjectRevision["counter"];
			readonly sceneId: string;
			readonly payload: TimelineBatchPayload;
	  };

/** Union result shape executors return (Task 0.4 wires it into Session). */
export type TimelineEditResult =
	| {
			readonly status: "applied";
			readonly commandId: string;
			readonly nextRevision: ProjectRevision;
			readonly patch: ProjectPatch;
			readonly undoToken: string;
			readonly document: ProjectDocument;
			readonly history?: ProjectHistoryState;
	  }
	| {
			readonly status: "unchanged";
			readonly commandId: string;
			readonly revision: ProjectRevision;
			readonly document: ProjectDocument;
			readonly history?: ProjectHistoryState;
	  }
	| {
			readonly status: "failed";
			readonly commandId: string;
			readonly error: EngineError;
	  };

// ---------------------------------------------------------------------------
// Strict parse for untrusted wire input (boundary validator)
// ---------------------------------------------------------------------------

const KINDS = new Set<string>(TIMELINE_COMMAND_KINDS);

/** Field whitelist per payload kind (strict: unknown keys reject). */
const PAYLOAD_FIELDS: Record<TimelineCommandKind, ReadonlySet<string>> = {
	"timeline.paste": new Set(["payloadVersion", "time", "tracks"]),
	"timeline.duplicate": new Set(["payloadVersion", "tracks"]),
	"timeline.edit-animation": new Set([
		"payloadVersion",
		"sourceTrackId",
		"elementId",
		"ripple",
		"action",
		"propertyPath",
		"descriptor",
		"time",
		"capturedTime",
		"value",
		"keyframeId",
		"interpolation",
		"keyframeIds",
		"sampleTime",
		"emptyChannelPolicy",
		"moves",
		"componentKey",
		"patch",
		"baseValue",
		"items",
	]),
	"timeline.edit-element": new Set([
		"payloadVersion",
		"sourceTrackId",
		"elementId",
		"action",
		"mediaId",
		"mediaType",
		"trimStart",
		"trimEnd",
		"name",
		"targetElementId",
		"override",
		"config",
		"slot",
		"value",
		"unitSystem",
		"startTime",
		"duration",
	]),
	"timeline.edit-movement": new Set([
		"payloadVersion",
		"sourceTrackId",
		"elementId",
		"action",
		"movementId",
		"startTime",
		"duration",
		"startPolicy",
		"timingPolicy",
		"preset",
		"startFov",
		"endFov",
		"propertyPath",
		"segmentIndex",
		"easing",
	]),
	"timeline.edit-retime": new Set([
		"payloadVersion",
		"sourceTrackId",
		"elementId",
		"ripple",
		"action",
		"rate",
		"maintainPitch",
		"time",
		"value",
		"keyframeId",
		"interpolation",
		"sourceTime",
		"keyframeIds",
		"sampleTime",
		"moves",
		"patch",
		"handleTimeDomain",
	]),
	"timeline.insert": new Set([
		"payloadVersion",
		"trackId",
		"beforeElementId",
		"element",
		"elementData",
		"placement",
		"mediaMetadata",
		"insertionDefaults",
	]),
	"timeline.trim": new Set([
		"payloadVersion",
		"elementId",
		"sourceTrackId",
		"startTime",
		"duration",
		"trimStart",
		"trimEnd",
		"ripplePolicy",
	]),
	"timeline.move": new Set([
		"payloadVersion",
		"elementId",
		"sourceTrackId",
		"toTrackId",
		"position",
		"startTime",
		"ripplePolicy",
	]),
	"timeline.resize": new Set([
		"payloadVersion",
		"elements",
		"side",
		"deltaTime",
		"ripplePolicy",
	]),
	"timeline.split": new Set([
		"payloadVersion",
		"elementId",
		"splitAtTime",
		"sourceTrackId",
		"rightElementId",
		"retainSide",
	]),
	"timeline.delete": new Set([
		"payloadVersion",
		"elementId",
		"sourceTrackId",
		"removeConnectedTransitions",
	]),
	"timeline.ripple-delete": new Set([
		"payloadVersion",
		"elementId",
		"gapPolicy",
		"sourceTrackId",
		"removeConnectedTransitions",
	]),
	"timeline.add-track": new Set([
		"payloadVersion",
		"type",
		"trackId",
		"name",
		"displayIndex",
		"placement",
	]),
	"timeline.remove-track": new Set(["payloadVersion", "trackId"]),
	"timeline.set-track-state": new Set([
		"payloadVersion",
		"trackId",
		"muted",
		"hidden",
	]),
	"timeline.add-bookmark": new Set(["payloadVersion", "time", "label"]),
	"timeline.edit-bookmark": new Set([
		"payloadVersion",
		"action",
		"time",
		"snapToFrame",
		"toTime",
		"updates",
	]),
	"timeline.set-transition": new Set([
		"payloadVersion",
		"elementAId",
		"elementBId",
		"transition",
	]),
	"timeline.remove-transition": new Set([
		"payloadVersion",
		"elementAId",
		"elementBId",
	]),
	"timeline.set-effect": new Set(["payloadVersion", "elementId", "effect"]),
	"timeline.edit-effect": new Set([
		"payloadVersion",
		"elementId",
		"sourceTrackId",
		"action",
		"effect",
		"effectId",
		"params",
		"enabled",
		"fromIndex",
		"toIndex",
		"effects",
	]),
	"timeline.remove-effect": new Set([
		"payloadVersion",
		"elementId",
		"effectId",
	]),
	"timeline.set-mask": new Set(["payloadVersion", "elementId", "mask"]),
	"timeline.remove-mask": new Set(["payloadVersion", "elementId", "maskId"]),
	"timeline.edit-mask": new Set([
		"payloadVersion",
		"elementId",
		"sourceTrackId",
		"action",
		"masks",
		"maskId",
		"inverted",
		"params",
		"localTime",
		"keyframeIds",
		"pointIds",
		"pointId",
		"segmentIndex",
		"segmentStartPointId",
		"segmentEndPointId",
		"canvasPoint",
		"bounds",
	]),
	"timeline.set-animation": new Set([
		"payloadVersion",
		"elementId",
		"propertyPath",
		"keyframes",
	]),
	"timeline.remove-animation": new Set([
		"payloadVersion",
		"elementId",
		"propertyPath",
	]),
	"timeline.set-params": new Set([
		"payloadVersion",
		"elementId",
		"params",
		"mode",
		"sourceTrackId",
	]),
	"timeline.set-element-state": new Set([
		"payloadVersion",
		"elementId",
		"sourceTrackId",
		"hidden",
		"isSourceAudioEnabled",
	]),
	"timeline.toggle-source-audio": new Set([
		"payloadVersion",
		"elementId",
		"sourceTrackId",
		"audioElementId",
		"newTrackId",
		"mediaAvailable",
		"mediaHasAudio",
	]),
	"timeline.edit-transition": new Set([
		"payloadVersion",
		"action",
		"sourceTrackId",
		"elementAId",
		"elementBId",
		"transitionId",
		"type",
		"params",
		"duration",
		"selection",
		"playheadTime",
		"existingPolicy",
		"target",
		"policy",
	]),
	"timeline.batch": new Set([
		"payloadVersion",
		"operations",
		"ripplePolicy",
		"pruneEmptyTracks",
	]),
};

const ELEMENT_SPEC_FIELDS = new Set([
	"id",
	"type",
	"startTime",
	"duration",
	"trimStart",
	"trimEnd",
	"params",
	"name",
	"mediaId",
	"sourceUrl",
	"sourceDuration",
]);

const BOOKMARK_UPDATE_FIELDS: Readonly<Record<string, true>> = {
	note: true,
	color: true,
	duration: true,
};

const ENVELOPE_FIELDS: Readonly<Record<string, true>> = {
	kind: true,
	commandId: true,
	expectedRevision: true,
	sceneId: true,
	payload: true,
	mergeKey: true,
	recordHistory: true,
};
const TRANSITION_SPEC_FIELDS: Readonly<Record<string, true>> = {
	id: true,
	type: true,
	duration: true,
	params: true,
	enabled: true,
};
const EFFECT_SPEC_FIELDS: Readonly<Record<string, true>> = {
	id: true,
	type: true,
	params: true,
	enabled: true,
};
const MASK_SPEC_FIELDS: Readonly<Record<string, true>> = {
	id: true,
	type: true,
	params: true,
};
const TRACK_TYPES: Readonly<Record<string, true>> = {
	video: true,
	text: true,
	audio: true,
	graphic: true,
	effect: true,
};

function isParamValue(value: unknown): value is TimelineParamValue {
	return (
		(typeof value === "number" && Number.isFinite(value)) ||
		typeof value === "string" ||
		typeof value === "boolean"
	);
}

function objectHasOnly(
	source: object,
	allowed: ReadonlySet<string> | Readonly<Record<string, true>>,
): source is Record<string, unknown> {
	return Object.keys(source).every((key) =>
		allowed instanceof Set ? allowed.has(key) : Object.hasOwn(allowed, key),
	);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isTicks(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Bookmark payloads share the exact JavaScript-safe integer range with Rust. */
function isBookmarkTicks(value: unknown): value is number {
	return isTicks(value) && value <= Number.MAX_SAFE_INTEGER;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validInsertIntent(
	fields: Record<string, unknown>,
	spec: Record<string, unknown>,
): boolean {
	if (fields.placement === undefined)
		return (
			fields.elementData === undefined &&
			fields.mediaMetadata === undefined &&
			fields.insertionDefaults === undefined
		);
	if (fields.trackId !== undefined || fields.beforeElementId !== undefined)
		return false;
	const placement = fields.placement;
	const data = fields.elementData;
	if (!isPlainObject(placement) || !isPlainObject(data) || !isJsonValue(data))
		return false;
	if (placement.mode === "explicit") {
		if (
			!Object.keys(placement).every((key) =>
				["mode", "trackId"].includes(key),
			) ||
			!isNonEmptyString(placement.trackId)
		)
			return false;
	} else if (placement.mode === "auto") {
		if (
			!Object.keys(placement).every((key) =>
				["mode", "newTrackId", "trackType", "insertIndex"].includes(key),
			) ||
			!isNonEmptyString(placement.newTrackId)
		)
			return false;
		if (
			placement.trackType !== undefined &&
			(typeof placement.trackType !== "string" ||
				TRACK_TYPES[placement.trackType] !== true)
		)
			return false;
		if (placement.insertIndex !== undefined && !isTicks(placement.insertIndex))
			return false;
	} else return false;
	for (const [key, value] of Object.entries(spec)) {
		if (
			data[key] === undefined ||
			canonicalJsonStringify(data[key]) !== canonicalJsonStringify(value)
		)
			return false;
	}
	const dimension = (value: unknown) =>
		Number.isInteger(value) &&
		Number(value) > 0 &&
		Number(value) <= 4_294_967_295;
	if (fields.mediaMetadata !== undefined) {
		const metadata = fields.mediaMetadata;
		if (
			!isPlainObject(metadata) ||
			!Object.keys(metadata).every((key) =>
				["width", "height", "fps"].includes(key),
			)
		)
			return false;
		if (metadata.width !== undefined && !dimension(metadata.width))
			return false;
		if (metadata.height !== undefined && !dimension(metadata.height))
			return false;
		if (
			metadata.fps !== undefined &&
			(typeof metadata.fps !== "number" ||
				!Number.isFinite(metadata.fps) ||
				metadata.fps <= 0)
		)
			return false;
	}
	if (fields.insertionDefaults !== undefined) {
		const defaults = fields.insertionDefaults;
		if (
			!isPlainObject(defaults) ||
			!Object.keys(defaults).every((key) =>
				["params", "canvasSize"].includes(key),
			)
		)
			return false;
		if (
			defaults.params !== undefined &&
			(!isPlainObject(defaults.params) ||
				!Object.values(defaults.params).every(isParamValue))
		)
			return false;
		if (defaults.canvasSize !== undefined) {
			const canvas = defaults.canvasSize;
			if (
				!isPlainObject(canvas) ||
				!Object.keys(canvas).every((key) =>
					["width", "height"].includes(key),
				) ||
				!dimension(canvas.width) ||
				!dimension(canvas.height)
			)
				return false;
		}
	}
	return true;
}

function portableJson(
	value: unknown,
	ancestors = new WeakSet<object>(),
): boolean {
	if (typeof value === "string" && /^data:(image|video)\//i.test(value))
		return false;
	if (value === null || isParamValue(value)) return true;
	if (typeof value !== "object" || value === null || ancestors.has(value))
		return false;
	if (
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) !== Object.prototype &&
		Object.getPrototypeOf(value) !== null
	)
		return false;
	ancestors.add(value);
	const valid = Object.entries(value).every(
		([key, entry]) =>
			!/^(pixels|bitmap|rawPixels|pixelData|rgba|rgba8|bytes|buffer|nativeHandle|textureHandle)$/i.test(
				key,
			) && portableJson(entry, ancestors),
	);
	ancestors.delete(value);
	return valid;
}

/** Opaque SDK values remain JSON data, without interpreting their schema. */
function isJsonValue(value: unknown): boolean {
	if (value === null || isParamValue(value)) return true;
	if (Array.isArray(value)) return value.every(isJsonValue);
	return isPlainObject(value) && Object.values(value).every(isJsonValue);
}

function isEffectOrTransitionSpec(
	value: unknown,
	transition: boolean,
): boolean {
	const allowed = transition ? TRANSITION_SPEC_FIELDS : EFFECT_SPEC_FIELDS;
	if (
		!isPlainObject(value) ||
		Object.keys(value).some((key) => allowed[key] !== true)
	)
		return false;
	if (!isNonEmptyString(value.id) || !isNonEmptyString(value.type))
		return false;
	if (transition && !isTicks(value.duration)) return false;
	if (
		value.params !== undefined &&
		(!isPlainObject(value.params) ||
			!Object.values(value.params).every(isJsonValue))
	)
		return false;
	return value.enabled === undefined || typeof value.enabled === "boolean";
}

function movementEasing(value: unknown): value is TimelineMovementEasing {
	return (
		Array.isArray(value) &&
		value.length === 4 &&
		value.every(finiteNumber) &&
		value[0] >= 0 &&
		value[0] <= 1 &&
		value[2] >= 0 &&
		value[2] <= 1
	);
}
/** Signed proposals are resolved by native movement geometry, not the wire guard. */
function safeMovementProposal(value: unknown): value is number {
	return finiteNumber(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
}
function safeMovementTime(value: unknown, positive = false): value is number {
	return (
		finiteNumber(value) &&
		Math.abs(value) <= Number.MAX_SAFE_INTEGER &&
		value >= 0 &&
		(!positive || value > 0)
	);
}
function validMovementPreset(value: unknown): boolean {
	if (
		!isPlainObject(value) ||
		!editFields(value, [
			"id",
			"label",
			"duration",
			"channels",
			"params",
			"relativeChannels",
		])
	)
		return false;
	if (
		!isNonEmptyString(value.id) ||
		typeof value.label !== "string" ||
		!safeMovementTime(value.duration, true)
	)
		return false;
	if (!isPlainObject(value.channels) || !isPlainObject(value.params))
		return false;
	for (const [name, keys] of Object.entries(value.channels)) {
		if (!isNonEmptyString(name) || !Array.isArray(keys) || keys.length === 0)
			return false;
		let previous = -1;
		for (const key of keys) {
			if (
				!isPlainObject(key) ||
				!editFields(key, ["time", "value", "easing"]) ||
				!finiteNumber(key.time) ||
				key.time < 0 ||
				key.time > 1 ||
				key.time <= previous ||
				!finiteNumber(key.value) ||
				(key.easing !== undefined && !movementEasing(key.easing))
			)
				return false;
			previous = key.time;
		}
	}
	for (const [key, item] of Object.entries(value.params)) {
		if (
			!key ||
			(typeof item !== "string" &&
				typeof item !== "boolean" &&
				!finiteNumber(item))
		)
			return false;
		if (key === "panorama.mode" && item !== "little-planet" && item !== "erp")
			return false;
	}
	return (
		value.relativeChannels === undefined ||
		(Array.isArray(value.relativeChannels) &&
			value.relativeChannels.every(isNonEmptyString))
	);
}
function validMovementEdit(fields: Record<string, unknown>): boolean {
	if (!portableJson(fields)) return false;
	if (
		!isNonEmptyString(fields.sourceTrackId) ||
		!isNonEmptyString(fields.elementId) ||
		!isNonEmptyString(fields.movementId)
	)
		return false;
	const only = (keys: readonly string[]) =>
		editFields(fields, [
			"payloadVersion",
			"sourceTrackId",
			"elementId",
			"action",
			"movementId",
			...keys,
		]);
	switch (fields.action) {
		case "apply-preset":
			return (
				only(["startTime", "preset", "startPolicy"]) &&
				(fields.startPolicy === undefined || fields.startPolicy === "exact"
					? safeMovementTime(fields.startTime)
					: (fields.startPolicy === "clamp-to-start" ||
							fields.startPolicy === "clamp-to-element") &&
						safeMovementProposal(fields.startTime)) &&
				validMovementPreset(fields.preset)
			);
		case "update-range": {
			if (!only(["startTime", "duration", "timingPolicy"])) return false;
			const hasStart = Object.hasOwn(fields, "startTime");
			const hasDuration = Object.hasOwn(fields, "duration");
			switch (fields.timingPolicy) {
				case undefined:
				case "exact":
					return (
						(hasStart || hasDuration) &&
						(!hasStart || safeMovementTime(fields.startTime)) &&
						(!hasDuration || safeMovementTime(fields.duration, true))
					);
				case "move":
				case "nudge":
				case "resize-left":
					return (
						hasStart && !hasDuration && safeMovementProposal(fields.startTime)
					);
				case "resize-right":
					return (
						hasDuration && !hasStart && safeMovementProposal(fields.duration)
					);
				default:
					return false;
			}
		}
		case "set-fov-endpoints":
			return (
				only(["startFov", "endFov"]) &&
				finiteNumber(fields.startFov) &&
				finiteNumber(fields.endFov)
			);
		case "set-channel-curve":
			return (
				only(["propertyPath", "segmentIndex", "easing"]) &&
				isNonEmptyString(fields.propertyPath) &&
				Number.isSafeInteger(fields.segmentIndex) &&
				(fields.segmentIndex as number) >= 0 &&
				(fields.easing === null || movementEasing(fields.easing))
			);
		case "set-transition-easing":
			return (
				only(["easing"]) &&
				(fields.easing === null || movementEasing(fields.easing))
			);
		case "remove":
			return only([]);
		default:
			return false;
	}
}

function textAnimationEasing(
	value: unknown,
): value is TimelineTextAnimationEasing {
	return (
		Array.isArray(value) &&
		value.length === 4 &&
		value.every(finiteNumber) &&
		value[0] >= 0 &&
		value[0] <= 1 &&
		value[2] >= 0 &&
		value[2] <= 1
	);
}

function validTextAnimationPhase(
	value: unknown,
	phase: "entrance" | "exit",
): boolean {
	if (
		!isPlainObject(value) ||
		!editFields(value, ["type", "duration", "stagger", "unit", "easing"])
	)
		return false;
	const validType =
		phase === "entrance"
			? [
					"typewriter",
					"fade-per-char",
					"bounce-in",
					"slide-up",
					"wave",
				].includes(value.type as string)
			: ["fade-out", "dissolve", "slide-down"].includes(value.type as string);
	return (
		validType &&
		isTicks(value.duration) &&
		isTicks(value.stagger) &&
		isNonEmptyString(value.unit) &&
		["character", "word", "line"].includes(value.unit) &&
		textAnimationEasing(value.easing)
	);
}

function validTextAnimationConfig(value: unknown): boolean {
	if (!isPlainObject(value) || !editFields(value, ["entrance", "exit"]))
		return false;
	if (Object.keys(value).length === 0) return false;
	return (
		(value.entrance === undefined ||
			validTextAnimationPhase(value.entrance, "entrance")) &&
		(value.exit === undefined || validTextAnimationPhase(value.exit, "exit"))
	);
}

function validElementEdit(fields: Record<string, unknown>): boolean {
	if (
		!portableJson(fields) ||
		!isNonEmptyString(fields.sourceTrackId) ||
		!isNonEmptyString(fields.elementId) ||
		!isNonEmptyString(fields.action)
	)
		return false;
	const only = (keys: readonly string[]) =>
		editFields(fields, [
			"payloadVersion",
			"sourceTrackId",
			"elementId",
			"action",
			...keys,
		]);
	switch (fields.action) {
		case "replace-media":
			return (
				only(["mediaId", "mediaType", "trimStart", "trimEnd", "name"]) &&
				isNonEmptyString(fields.mediaId) &&
				["video", "image", "audio"].includes(fields.mediaType as string) &&
				isTicks(fields.trimStart) &&
				isTicks(fields.trimEnd) &&
				(fields.trimStart as number) + (fields.trimEnd as number) <=
					Number.MAX_SAFE_INTEGER &&
				(fields.name === undefined || isNonEmptyString(fields.name))
			);
		case "set-template-override": {
			if (
				!only(["targetElementId", "override"]) ||
				!isNonEmptyString(fields.targetElementId)
			)
				return false;
			const override = fields.override;
			if (override === null) return true;
			if (!isPlainObject(override) || !isNonEmptyString(override.kind))
				return false;
			if (override.kind === "text")
				return (
					editFields(override, ["kind", "value"]) &&
					typeof override.value === "string"
				);
			return (
				override.kind === "media" &&
				editFields(override, ["kind", "mediaId", "trimStart"]) &&
				isNonEmptyString(override.mediaId) &&
				isTicks(override.trimStart)
			);
		}
		case "set-name":
			return only(["name"]) && isNonEmptyString(fields.name);
		case "set-timing": {
			const keys = ["startTime", "duration", "trimStart", "trimEnd"];
			return (
				only(keys) &&
				keys.some((key) => fields[key] !== undefined) &&
				keys.every((key) => fields[key] === undefined || isTicks(fields[key]))
			);
		}
		case "set-text-animation":
			return (
				only(["config"]) &&
				(fields.config === null || validTextAnimationConfig(fields.config))
			);
		case "set-gauge-binding":
			return (
				only(["slot", "value"]) &&
				isNonEmptyString(fields.slot) &&
				isNonEmptyString(fields.value)
			);
		case "set-gauge-unit-system":
			return (
				only(["unitSystem"]) &&
				(fields.unitSystem === "metric" || fields.unitSystem === "imperial")
			);
		default:
			return false;
	}
}

function isMaskSpec(value: unknown): value is MaskSpec {
	return (
		isPlainObject(value) &&
		Object.keys(value).every((key) => MASK_SPEC_FIELDS[key] === true) &&
		isNonEmptyString(value.id) &&
		isNonEmptyString(value.type) &&
		(value.params === undefined || isJsonValue(value.params))
	);
}

/** Structural type guard for all public command kinds. Unknown typed
 * fields reject; opaque JSON contents retain their existing SDK semantics.
 */
function isBatchOperation(
	value: unknown,
	sceneId: string,
	expectedRevision: number,
): value is TimelineBatchOperation {
	if (
		!isPlainObject(value) ||
		Object.keys(value).some((key) => key !== "kind" && key !== "payload")
	)
		return false;
	if (
		typeof value.kind !== "string" ||
		value.kind === "timeline.batch" ||
		!KINDS.has(value.kind)
	)
		return false;
	return isTimelineEditCommand({
		kind: value.kind,
		commandId: "batch-operation",
		expectedRevision,
		sceneId,
		payload: value.payload,
	});
}

function editFields(
	value: Record<string, unknown>,
	fields: readonly string[],
): boolean {
	return Object.keys(value).every((key) => fields.includes(key));
}
function signedTicks(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value);
}
function finiteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}
function validCurvePatch(value: unknown): boolean {
	if (
		!isPlainObject(value) ||
		Object.keys(value).length === 0 ||
		!editFields(value, [
			"leftHandle",
			"rightHandle",
			"segmentToNext",
			"tangentMode",
		])
	)
		return false;
	for (const side of ["leftHandle", "rightHandle"] as const) {
		if (!Object.hasOwn(value, side)) continue;
		const handle = value[side];
		if (handle === null) continue;
		if (
			!isPlainObject(handle) ||
			!editFields(handle, ["dt", "dv"]) ||
			!signedTicks(handle.dt) ||
			!finiteNumber(handle.dv) ||
			(side === "leftHandle" ? handle.dt > 0 : handle.dt < 0)
		)
			return false;
	}
	return (
		(!Object.hasOwn(value, "segmentToNext") ||
			["step", "linear", "bezier"].includes(value.segmentToNext as string)) &&
		(!Object.hasOwn(value, "tangentMode") ||
			["auto", "aligned", "broken", "flat"].includes(
				value.tangentMode as string,
			))
	);
}
function validAnimationDescriptor(path: unknown, descriptor: unknown): boolean {
	if (
		!isNonEmptyString(path) ||
		path === "retime.speed" ||
		!isPlainObject(descriptor) ||
		!editFields(descriptor, ["version", "target", "codec", "value"]) ||
		descriptor.version !== 1
	)
		return false;
	const target = descriptor.target;
	const value = descriptor.value;
	if (
		!isPlainObject(target) ||
		!editFields(target, [
			"kind",
			"elementType",
			"paramKey",
			"definitionId",
			"instanceId",
		]) ||
		!isNonEmptyString(target.elementType) ||
		!isNonEmptyString(target.paramKey) ||
		!isPlainObject(value)
	)
		return false;
	let expectedPath: string;
	switch (target.kind) {
		case "element-param":
			if (
				Object.hasOwn(target, "definitionId") ||
				Object.hasOwn(target, "instanceId")
			)
				return false;
			expectedPath = target.paramKey;
			break;
		case "graphic-param":
			if (
				!isNonEmptyString(target.definitionId) ||
				Object.hasOwn(target, "instanceId")
			)
				return false;
			expectedPath = `params.${target.paramKey}`;
			break;
		case "effect-param":
		case "mask-param":
			if (
				!isNonEmptyString(target.definitionId) ||
				!isNonEmptyString(target.instanceId)
			)
				return false;
			expectedPath = `${target.kind === "effect-param" ? "effects" : "masks"}.${target.instanceId}.params.${target.paramKey}`;
			break;
		default:
			return false;
	}
	if (path !== expectedPath) return false;
	switch (value.type) {
		case "number":
			return (
				descriptor.codec === "scalar-number-v1" &&
				editFields(value, [
					"type",
					"defaultValue",
					"step",
					"precision",
					"min",
					"max",
				]) &&
				finiteNumber(value.defaultValue) &&
				finiteNumber(value.step) &&
				value.step > 0 &&
				(!Object.hasOwn(value, "precision") ||
					value.precision === "continuous") &&
				(!Object.hasOwn(value, "min") || finiteNumber(value.min)) &&
				(!Object.hasOwn(value, "max") || finiteNumber(value.max))
			);
		case "boolean":
			return (
				descriptor.codec === "discrete-boolean-v1" &&
				editFields(value, ["type", "defaultValue"]) &&
				typeof value.defaultValue === "boolean"
			);
		case "select":
			return (
				descriptor.codec === "discrete-string-v1" &&
				editFields(value, ["type", "defaultValue", "options"]) &&
				typeof value.defaultValue === "string" &&
				Array.isArray(value.options) &&
				value.options.every((option) => typeof option === "string")
			);
		case "text":
		case "font":
		case "file":
			return (
				descriptor.codec === "discrete-string-v1" &&
				editFields(value, ["type", "defaultValue"]) &&
				typeof value.defaultValue === "string"
			);
		case "color":
			return (
				descriptor.codec === "linear-rgba-v1" &&
				editFields(value, ["type", "defaultValue"]) &&
				typeof value.defaultValue === "string"
			);
		default:
			return false;
	}
}
function validEditInterpolation(value: Record<string, unknown>): boolean {
	return (
		!Object.hasOwn(value, "interpolation") ||
		["linear", "hold", "bezier"].includes(value.interpolation as string)
	);
}
function validEditMoves(value: unknown, speed: boolean): boolean {
	if (!Array.isArray(value) || value.length === 0) return false;
	const ids = new Set<string>();
	return value.every((move) => {
		if (
			!isPlainObject(move) ||
			!editFields(
				move,
				speed ? ["keyframeId", "time", "sourceTime"] : ["keyframeId", "time"],
			) ||
			!isNonEmptyString(move.keyframeId) ||
			ids.has(move.keyframeId) ||
			!signedTicks(move.time) ||
			(Object.hasOwn(move, "sourceTime") && !signedTicks(move.sourceTime))
		)
			return false;
		ids.add(move.keyframeId);
		return true;
	});
}
function validEditIds(value: unknown): boolean {
	return (
		Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString)
	);
}
function validAnimationPasteItem(item: unknown): boolean {
	if (!isPlainObject(item)) return false;
	const speed = item.propertyPath === "retime.speed";
	if (
		!editFields(
			item,
			speed
				? [
						"propertyPath",
						"time",
						"value",
						"keyframeId",
						"interpolation",
						"sourceTime",
						"curvePatches",
					]
				: [
						"propertyPath",
						"descriptor",
						"time",
						"value",
						"keyframeId",
						"interpolation",
						"curvePatches",
					],
		) ||
		!signedTicks(item.time) ||
		!isNonEmptyString(item.keyframeId) ||
		!validEditInterpolation(item)
	)
		return false;
	if (
		speed
			? !finiteNumber(item.value) ||
				(Object.hasOwn(item, "sourceTime") && !signedTicks(item.sourceTime))
			: !validAnimationDescriptor(item.propertyPath, item.descriptor) ||
				!isParamValue(item.value)
	)
		return false;
	if (!Object.hasOwn(item, "curvePatches")) return true;
	return (
		Array.isArray(item.curvePatches) &&
		item.curvePatches.every(
			(entry) =>
				isPlainObject(entry) &&
				editFields(entry, ["componentKey", "patch"]) &&
				(speed
					? entry.componentKey === "value"
					: isNonEmptyString(entry.componentKey)) &&
				validCurvePatch(entry.patch),
		)
	);
}
function validSemanticEdit(
	fields: Record<string, unknown>,
	speed: boolean,
): boolean {
	if (!portableJson(fields)) return false;
	const common = [
		"payloadVersion",
		"sourceTrackId",
		"elementId",
		"ripple",
		"action",
	];
	if (
		!isNonEmptyString(fields.sourceTrackId) ||
		!isNonEmptyString(fields.elementId) ||
		(Object.hasOwn(fields, "ripple") &&
			fields.ripple !== "close" &&
			fields.ripple !== "leave")
	)
		return false;
	const only = (keys: readonly string[]) =>
		editFields(fields, [...common, ...keys]);
	if (speed) {
		switch (fields.action) {
			case "set-constant":
				return (
					only(["rate", "maintainPitch"]) &&
					finiteNumber(fields.rate) &&
					(!Object.hasOwn(fields, "maintainPitch") ||
						typeof fields.maintainPitch === "boolean")
				);
			case "set-pitch":
				return (
					only(["maintainPitch"]) && typeof fields.maintainPitch === "boolean"
				);
			case "clear":
				return only([]);
			case "upsert-point":
				return (
					only([
						"time",
						"value",
						"keyframeId",
						"interpolation",
						"sourceTime",
					]) &&
					signedTicks(fields.time) &&
					finiteNumber(fields.value) &&
					isNonEmptyString(fields.keyframeId) &&
					validEditInterpolation(fields) &&
					(!Object.hasOwn(fields, "sourceTime") ||
						signedTicks(fields.sourceTime))
				);
			case "remove-points":
				return (
					only(["keyframeIds", "sampleTime"]) &&
					validEditIds(fields.keyframeIds) &&
					signedTicks(fields.sampleTime)
				);
			case "move-points":
				return only(["moves"]) && validEditMoves(fields.moves, true);
			case "curve":
				return (
					only(["keyframeId", "patch", "handleTimeDomain"]) &&
					isNonEmptyString(fields.keyframeId) &&
					validCurvePatch(fields.patch) &&
					(fields.handleTimeDomain === "source" ||
						fields.handleTimeDomain === "clip")
				);
			default:
				return false;
		}
	}
	if (fields.action === "paste")
		return (
			only(["items"]) &&
			Array.isArray(fields.items) &&
			fields.items.length > 0 &&
			fields.items.every(validAnimationPasteItem)
		);
	if (!validAnimationDescriptor(fields.propertyPath, fields.descriptor))
		return false;
	const path = ["propertyPath", "descriptor"];
	const ordinaryOnly = (keys: readonly string[]) => only([...path, ...keys]);
	switch (fields.action) {
		case "upsert":
			return (
				ordinaryOnly(["time", "value", "keyframeId", "interpolation"]) &&
				signedTicks(fields.time) &&
				isParamValue(fields.value) &&
				isNonEmptyString(fields.keyframeId) &&
				validEditInterpolation(fields)
			);
		case "remove-keys":
			return (
				ordinaryOnly(["keyframeIds", "sampleTime", "emptyChannelPolicy"]) &&
				validEditIds(fields.keyframeIds) &&
				signedTicks(fields.sampleTime) &&
				(fields.emptyChannelPolicy === "keep-base" ||
					fields.emptyChannelPolicy === "sample-base")
			);
		case "move-keys":
			return ordinaryOnly(["moves"]) && validEditMoves(fields.moves, false);
		case "curve":
			return (
				ordinaryOnly(["componentKey", "keyframeId", "patch"]) &&
				isNonEmptyString(fields.componentKey) &&
				isNonEmptyString(fields.keyframeId) &&
				validCurvePatch(fields.patch)
			);
		case "property-value":
			return (
				ordinaryOnly(["capturedTime", "value", "keyframeId"]) &&
				signedTicks(fields.capturedTime) &&
				isParamValue(fields.value) &&
				isNonEmptyString(fields.keyframeId)
			);
		case "clear-path":
			return (
				ordinaryOnly(["baseValue"]) &&
				(!Object.hasOwn(fields, "baseValue") || isParamValue(fields.baseValue))
			);
		default:
			return false;
	}
}
function validPasteTracks(value: unknown): boolean {
	if (!Array.isArray(value) || value.length < 1 || value.length > 1024)
		return false;
	const sourceIds = new Set<string>();
	const trackIds = new Set<string>();
	const elementIds = new Set<string>();
	let total = 0;
	for (const group of value) {
		if (
			!isPlainObject(group) ||
			!editFields(group, [
				"sourceTrackId",
				"newTrackId",
				"trackType",
				"elements",
			]) ||
			!isNonEmptyString(group.sourceTrackId) ||
			!isNonEmptyString(group.newTrackId) ||
			typeof group.trackType !== "string" ||
			TRACK_TYPES[group.trackType] !== true ||
			sourceIds.has(group.sourceTrackId) ||
			trackIds.has(group.newTrackId) ||
			!Array.isArray(group.elements) ||
			group.elements.length < 1
		)
			return false;
		sourceIds.add(group.sourceTrackId);
		trackIds.add(group.newTrackId);
		const groupIds = new Set<string>();
		for (const item of group.elements) {
			if (
				!isPlainObject(item) ||
				!editFields(item, ["newElementId", "elementData"]) ||
				!isNonEmptyString(item.newElementId) ||
				groupIds.has(item.newElementId) ||
				elementIds.has(item.newElementId) ||
				!isPlainObject(item.elementData)
			)
				return false;
			const data = item.elementData;
			if (
				Object.hasOwn(data, "id") ||
				!Object.hasOwn(data, "type") ||
				typeof data.type !== "string" ||
				data.type.length === 0 ||
				!Object.hasOwn(data, "name") ||
				typeof data.name !== "string" ||
				!Object.hasOwn(data, "startTime") ||
				!signedTicks(data.startTime) ||
				!Object.hasOwn(data, "duration") ||
				!isTicks(data.duration) ||
				!Object.hasOwn(data, "trimStart") ||
				!isTicks(data.trimStart) ||
				!Object.hasOwn(data, "trimEnd") ||
				!isTicks(data.trimEnd) ||
				!Object.hasOwn(data, "params") ||
				!isPlainObject(data.params) ||
				!portableJson(data)
			)
				return false;
			groupIds.add(item.newElementId);
			elementIds.add(item.newElementId);
			total += 1;
			if (total > 1024) return false;
		}
	}
	return true;
}

function validDuplicateTracks(value: unknown): boolean {
	if (!Array.isArray(value) || value.length === 0 || value.length > 1024)
		return false;
	const sources = new Set<string>();
	const tracks = new Set<string>();
	const newElements = new Set<string>();
	let total = 0;
	for (const group of value) {
		if (
			!isPlainObject(group) ||
			!editFields(group, ["sourceTrackId", "newTrackId", "elements"]) ||
			!isNonEmptyString(group.sourceTrackId) ||
			!isNonEmptyString(group.newTrackId) ||
			sources.has(group.sourceTrackId) ||
			tracks.has(group.newTrackId) ||
			!Array.isArray(group.elements) ||
			group.elements.length === 0
		)
			return false;
		sources.add(group.sourceTrackId);
		tracks.add(group.newTrackId);
		total += group.elements.length;
		if (total > 1024) return false;
		const elements = new Set<string>();
		for (const element of group.elements) {
			if (
				!isPlainObject(element) ||
				!editFields(element, ["elementId", "newElementId"]) ||
				!isNonEmptyString(element.elementId) ||
				!isNonEmptyString(element.newElementId) ||
				elements.has(element.elementId) ||
				newElements.has(element.newElementId)
			)
				return false;
			elements.add(element.elementId);
			newElements.add(element.newElementId);
		}
	}
	return true;
}

function isTimelineEditCommand(input: unknown): input is TimelineEditCommand {
	if (!isPlainObject(input)) return false;
	const envelope = input;
	if (Object.keys(envelope).some((key) => ENVELOPE_FIELDS[key] !== true))
		return false;
	if (envelope.mergeKey !== undefined && typeof envelope.mergeKey !== "string")
		return false;
	if (
		envelope.recordHistory !== undefined &&
		typeof envelope.recordHistory !== "boolean"
	)
		return false;
	const kind = envelope.kind;
	if (typeof kind !== "string" || !KINDS.has(kind)) return false;
	if (!isNonEmptyString(envelope.commandId)) return false;
	if (!isTicks(envelope.expectedRevision)) return false;
	if (!isNonEmptyString(envelope.sceneId)) return false;
	const payload = envelope.payload;
	if (
		!isPlainObject(payload) ||
		!objectHasOnly(payload, PAYLOAD_FIELDS[kind as TimelineCommandKind])
	)
		return false;
	const fields = payload as Record<string, unknown>;
	const batchSceneId = envelope.sceneId;
	const batchExpectedRevision = envelope.expectedRevision;
	if (!isNonEmptyString(batchSceneId) || !isTicks(batchExpectedRevision))
		return false;
	if (fields.payloadVersion !== TIMELINE_COMMAND_PAYLOAD_VERSION) return false;
	switch (kind) {
		case "timeline.paste":
			return signedTicks(fields.time) && validPasteTracks(fields.tracks);
		case "timeline.duplicate":
			return validDuplicateTracks(fields.tracks);
		case "timeline.edit-animation":
			return validSemanticEdit(fields, false);
		case "timeline.edit-retime":
			return validSemanticEdit(fields, true);
		case "timeline.edit-movement":
			return validMovementEdit(fields);
		case "timeline.edit-element":
			return validElementEdit(fields);
		case "timeline.batch": {
			if (
				fields.ripplePolicy !== undefined &&
				fields.ripplePolicy !== "close" &&
				fields.ripplePolicy !== "leave"
			)
				return false;
			if (
				fields.pruneEmptyTracks !== undefined &&
				typeof fields.pruneEmptyTracks !== "boolean"
			)
				return false;
			if (!Array.isArray(fields.operations) || fields.operations.length === 0)
				return false;
			if (
				!fields.operations.every((operation) =>
					isBatchOperation(operation, batchSceneId, batchExpectedRevision),
				)
			)
				return false;
			break;
		}
		case "timeline.insert": {
			if (fields.trackId !== undefined && !isNonEmptyString(fields.trackId))
				return false;
			if (fields.placement === undefined && !isNonEmptyString(fields.trackId))
				return false;
			if (
				fields.beforeElementId !== undefined &&
				!isNonEmptyString(fields.beforeElementId)
			)
				return false;
			const element = fields.element;
			if (
				!isPlainObject(element) ||
				!objectHasOnly(element, ELEMENT_SPEC_FIELDS)
			)
				return false;
			const spec = element as Record<string, unknown>;
			if (!isNonEmptyString(spec.id)) return false;
			if (!isNonEmptyString(spec.type)) return false;
			if (!isTicks(spec.startTime)) return false;
			if (!isTicks(spec.duration)) return false;
			if (!isTicks(spec.trimStart)) return false;
			if (!isTicks(spec.trimEnd)) return false;
			if (!isPlainObject(spec.params)) return false;
			if (!Object.values(spec.params).every(isParamValue)) return false;
			for (const field of ["name", "mediaId", "sourceUrl"] as const) {
				if (spec[field] !== undefined && !isNonEmptyString(spec[field]))
					return false;
			}
			if (spec.sourceDuration !== undefined && !isTicks(spec.sourceDuration))
				return false;
			if (!validInsertIntent(fields, spec)) return false;
			break;
		}
		case "timeline.resize": {
			if (
				!signedTicks(fields.deltaTime) ||
				(fields.side !== "left" && fields.side !== "right") ||
				!Array.isArray(fields.elements) ||
				fields.elements.length === 0 ||
				fields.elements.length > 10000
			)
				return false;
			const seen = new Set<string>();
			for (const ref of fields.elements) {
				if (
					!isPlainObject(ref) ||
					!editFields(ref, ["trackId", "elementId"]) ||
					!isNonEmptyString(ref.trackId) ||
					!isNonEmptyString(ref.elementId)
				)
					return false;
				const key = JSON.stringify([ref.trackId, ref.elementId]);
				if (seen.has(key)) return false;
				seen.add(key);
			}
			if (
				fields.ripplePolicy !== undefined &&
				fields.ripplePolicy !== "close" &&
				fields.ripplePolicy !== "leave"
			)
				return false;
			break;
		}
		case "timeline.trim": {
			if (!isNonEmptyString(fields.elementId)) return false;
			if (
				fields.sourceTrackId !== undefined &&
				!isNonEmptyString(fields.sourceTrackId)
			)
				return false;
			for (const field of [
				"startTime",
				"duration",
				"trimStart",
				"trimEnd",
			] as const) {
				if (fields[field] !== undefined && !isTicks(fields[field]))
					return false;
			}
			if (
				fields.ripplePolicy !== undefined &&
				fields.ripplePolicy !== "close" &&
				fields.ripplePolicy !== "leave"
			)
				return false;
			break;
		}
		case "timeline.move": {
			if (!isNonEmptyString(fields.elementId)) return false;
			if (!isNonEmptyString(fields.toTrackId)) return false;
			if (
				fields.sourceTrackId !== undefined &&
				!isNonEmptyString(fields.sourceTrackId)
			)
				return false;
			if (fields.startTime !== undefined && !isTicks(fields.startTime))
				return false;
			if (
				fields.position !== undefined &&
				(!Number.isSafeInteger(fields.position) ||
					(fields.position as number) < 0)
			)
				return false;
			if (
				fields.ripplePolicy !== undefined &&
				fields.ripplePolicy !== "close" &&
				fields.ripplePolicy !== "leave"
			)
				return false;
			break;
		}
		case "timeline.split": {
			if (!isNonEmptyString(fields.elementId)) return false;
			if (!isTicks(fields.splitAtTime)) return false;
			for (const field of ["sourceTrackId", "rightElementId"] as const) {
				if (fields[field] !== undefined && !isNonEmptyString(fields[field]))
					return false;
			}
			if (
				fields.retainSide !== undefined &&
				fields.retainSide !== "both" &&
				fields.retainSide !== "left" &&
				fields.retainSide !== "right"
			)
				return false;
			break;
		}
		case "timeline.delete":
		case "timeline.ripple-delete": {
			if (!isNonEmptyString(fields.elementId)) return false;
			if (
				fields.sourceTrackId !== undefined &&
				!isNonEmptyString(fields.sourceTrackId)
			)
				return false;
			if (
				fields.removeConnectedTransitions !== undefined &&
				typeof fields.removeConnectedTransitions !== "boolean"
			)
				return false;
			if (kind === "timeline.ripple-delete") {
				if (fields.gapPolicy !== "close" && fields.gapPolicy !== "leave")
					return false;
			}
			break;
		}
		case "timeline.add-track": {
			if (typeof fields.type !== "string" || TRACK_TYPES[fields.type] !== true)
				return false;
			if (!isNonEmptyString(fields.trackId)) return false;
			if (fields.displayIndex !== undefined && !isTicks(fields.displayIndex))
				return false;
			if (fields.placement !== undefined && fields.placement !== "default")
				return false;
			if (fields.name !== undefined && typeof fields.name !== "string")
				return false;
			break;
		}
		case "timeline.remove-track": {
			if (!isNonEmptyString(fields.trackId)) return false;
			break;
		}
		case "timeline.set-track-state": {
			if (!isNonEmptyString(fields.trackId)) return false;
			if (fields.muted === undefined && fields.hidden === undefined)
				return false;
			for (const field of ["muted", "hidden"] as const) {
				if (fields[field] !== undefined && typeof fields[field] !== "boolean")
					return false;
			}
			break;
		}
		case "timeline.set-element-state": {
			if (!isNonEmptyString(fields.elementId)) return false;
			if (
				fields.sourceTrackId !== undefined &&
				!isNonEmptyString(fields.sourceTrackId)
			)
				return false;
			if (
				fields.hidden === undefined &&
				fields.isSourceAudioEnabled === undefined
			)
				return false;
			for (const field of ["hidden", "isSourceAudioEnabled"] as const) {
				if (fields[field] !== undefined && typeof fields[field] !== "boolean")
					return false;
			}
			break;
		}
		case "timeline.toggle-source-audio": {
			for (const field of [
				"elementId",
				"sourceTrackId",
				"audioElementId",
				"newTrackId",
			] as const) {
				if (!isNonEmptyString(fields[field])) return false;
			}
			if (typeof fields.mediaAvailable !== "boolean") return false;
			if (
				fields.mediaHasAudio !== undefined &&
				typeof fields.mediaHasAudio !== "boolean"
			)
				return false;
			break;
		}
		case "timeline.edit-bookmark": {
			if (!isBookmarkTicks(fields.time)) return false;
			if (
				fields.snapToFrame !== undefined &&
				typeof fields.snapToFrame !== "boolean"
			)
				return false;
			if (fields.toTime !== undefined && !isBookmarkTicks(fields.toTime))
				return false;
			if (fields.action === "toggle" || fields.action === "remove") {
				if (fields.toTime !== undefined || fields.updates !== undefined)
					return false;
			} else if (fields.action === "update") {
				if (
					fields.toTime !== undefined ||
					!isPlainObject(fields.updates) ||
					!Object.keys(fields.updates).every(
						(key) => BOOKMARK_UPDATE_FIELDS[key] === true,
					)
				)
					return false;
				const updates = fields.updates;
				if (
					updates.note !== undefined &&
					updates.note !== null &&
					typeof updates.note !== "string"
				)
					return false;
				if (
					updates.color !== undefined &&
					updates.color !== null &&
					typeof updates.color !== "string"
				)
					return false;
				if (
					updates.duration !== undefined &&
					updates.duration !== null &&
					!isBookmarkTicks(updates.duration)
				)
					return false;
			} else if (fields.action === "move") {
				if (fields.toTime === undefined || fields.updates !== undefined)
					return false;
			} else return false;
			break;
		}
		case "timeline.add-bookmark": {
			if (!isTicks(fields.time)) return false;
			if (fields.label !== undefined && typeof fields.label !== "string")
				return false;
			break;
		}
		case "timeline.edit-transition": {
			if (typeof fields.action !== "string") return false;
			const action = fields.action;
			const actionFields: Readonly<Record<string, readonly string[]>> = {
				add: [
					"payloadVersion",
					"action",
					"sourceTrackId",
					"elementAId",
					"elementBId",
					"transitionId",
					"type",
					"params",
					"duration",
				],
				apply: [
					"payloadVersion",
					"action",
					"transitionId",
					"type",
					"params",
					"duration",
					"selection",
					"playheadTime",
					"existingPolicy",
				],
				"change-type": ["payloadVersion", "action", "target", "type", "params"],
				"set-duration": [
					"payloadVersion",
					"action",
					"target",
					"duration",
					"policy",
				],
				"set-params": ["payloadVersion", "action", "target", "params"],
				remove: ["payloadVersion", "action", "target"],
			};
			if (
				!Object.hasOwn(actionFields, action) ||
				!Object.keys(fields).every((key) => actionFields[action].includes(key))
			)
				return false;
			const jsonMap = (v: unknown) => isPlainObject(v) && portableJson(v);
			const target = (v: unknown): boolean => {
				if (!isPlainObject(v) || !isNonEmptyString(v.mode)) return false;
				if (v.mode === "exact")
					return (
						Object.keys(v).length === 3 &&
						isNonEmptyString(v.sourceTrackId) &&
						isNonEmptyString(v.transitionId)
					);
				if (v.mode === "first-match")
					return Object.keys(v).length === 2 && isNonEmptyString(v.query);
				return false;
			};
			if (action === "add")
				return (
					isNonEmptyString(fields.sourceTrackId) &&
					isNonEmptyString(fields.elementAId) &&
					isNonEmptyString(fields.elementBId) &&
					isNonEmptyString(fields.transitionId) &&
					isNonEmptyString(fields.type) &&
					jsonMap(fields.params) &&
					typeof fields.duration === "number" &&
					Number.isSafeInteger(fields.duration) &&
					fields.duration > 0
				);
			if (action === "apply")
				return (
					isNonEmptyString(fields.transitionId) &&
					isNonEmptyString(fields.type) &&
					jsonMap(fields.params) &&
					typeof fields.duration === "number" &&
					Number.isSafeInteger(fields.duration) &&
					fields.duration > 0 &&
					Array.isArray(fields.selection) &&
					fields.selection.every(
						(v) =>
							isPlainObject(v) &&
							Object.keys(v).length === 2 &&
							isNonEmptyString(v.trackId) &&
							isNonEmptyString(v.elementId),
					) &&
					typeof fields.playheadTime === "number" &&
					Number.isSafeInteger(fields.playheadTime) &&
					fields.playheadTime >= 0 &&
					(fields.existingPolicy === "change-type" ||
						fields.existingPolicy === "reject-different")
				);
			if (action === "change-type")
				return (
					target(fields.target) &&
					isNonEmptyString(fields.type) &&
					jsonMap(fields.params)
				);
			if (action === "set-duration")
				return (
					target(fields.target) &&
					typeof fields.duration === "number" &&
					Number.isFinite(fields.duration) &&
					Math.abs(fields.duration) <= Number.MAX_SAFE_INTEGER &&
					(fields.policy === "direct" ||
						fields.policy === "properties" ||
						fields.policy === "drag") &&
					(fields.policy !== "direct" ||
						(Number.isSafeInteger(fields.duration) && fields.duration > 0)) &&
					(fields.policy !== "properties" || fields.duration > 0)
				);
			if (action === "set-params")
				return target(fields.target) && jsonMap(fields.params);
			if (action === "remove") return target(fields.target);
			return false;
		}
		case "timeline.set-transition":
		case "timeline.remove-transition": {
			if (
				!isNonEmptyString(fields.elementAId) ||
				!isNonEmptyString(fields.elementBId)
			)
				return false;
			if (
				kind === "timeline.set-transition" &&
				!isEffectOrTransitionSpec(fields.transition, true)
			)
				return false;
			break;
		}
		case "timeline.edit-effect": {
			if (
				!isNonEmptyString(fields.elementId) ||
				!isNonEmptyString(fields.sourceTrackId)
			)
				return false;
			const actionFields: Record<string, readonly string[]> = {
				add: ["effect"],
				remove: ["effectId"],
				params: ["effectId", "params"],
				"set-enabled": ["effectId", "enabled"],
				reorder: ["fromIndex", "toIndex"],
				"replace-list": ["effects"],
			};
			if (
				typeof fields.action !== "string" ||
				!Object.hasOwn(actionFields, fields.action)
			)
				return false;
			const allowed = [
				"payloadVersion",
				"elementId",
				"sourceTrackId",
				"action",
				...actionFields[fields.action],
			];
			if (Object.keys(fields).some((key) => !allowed.includes(key)))
				return false;
			const params = (value: unknown) =>
				isPlainObject(value) &&
				Object.values(value).every(isParamValue) &&
				portableJson(value);
			const effect = (value: unknown) =>
				isPlainObject(value) &&
				isNonEmptyString(value.id) &&
				isNonEmptyString(value.type) &&
				typeof value.enabled === "boolean" &&
				params(value.params) &&
				portableJson(value);
			switch (fields.action) {
				case "add":
					if (!effect(fields.effect)) return false;
					break;
				case "remove":
					if (!isNonEmptyString(fields.effectId)) return false;
					break;
				case "params":
					if (!isNonEmptyString(fields.effectId) || !params(fields.params))
						return false;
					break;
				case "set-enabled":
					if (
						!isNonEmptyString(fields.effectId) ||
						typeof fields.enabled !== "boolean"
					)
						return false;
					break;
				case "reorder":
					if (!isTicks(fields.fromIndex) || !isTicks(fields.toIndex))
						return false;
					break;
				case "replace-list":
					if (!Array.isArray(fields.effects) || !fields.effects.every(effect))
						return false;
					break;
			}
			break;
		}
		case "timeline.edit-mask": {
			if (
				!isNonEmptyString(fields.elementId) ||
				!isNonEmptyString(fields.sourceTrackId)
			)
				return false;
			const actionFields: Record<string, readonly string[]> = {
				"replace-list": ["masks"],
				remove: ["maskId"],
				"set-inverted": ["maskId", "inverted"],
				params: ["maskId", "params", "localTime", "keyframeIds"],
				"delete-points": ["maskId", "pointIds"],
				"insert-point": [
					"maskId",
					"pointId",
					"segmentIndex",
					"segmentStartPointId",
					"segmentEndPointId",
					"canvasPoint",
					"bounds",
					"localTime",
				],
				"append-point": [
					"maskId",
					"pointId",
					"canvasPoint",
					"bounds",
					"localTime",
				],
			};
			if (
				typeof fields.action !== "string" ||
				!Object.hasOwn(actionFields, fields.action)
			)
				return false;
			const allowed = [
				"payloadVersion",
				"elementId",
				"sourceTrackId",
				"action",
				...actionFields[fields.action],
			];
			if (Object.keys(fields).some((key) => !allowed.includes(key)))
				return false;
			if (fields.action !== "replace-list" && !isNonEmptyString(fields.maskId))
				return false;
			switch (fields.action) {
				case "replace-list":
					if (
						!Array.isArray(fields.masks) ||
						!fields.masks.every(
							(value) =>
								isPlainObject(value) &&
								isNonEmptyString(value.id) &&
								isNonEmptyString(value.type) &&
								isPlainObject(value.params) &&
								portableJson(value),
						)
					)
						return false;
					break;
				case "set-inverted":
					if (typeof fields.inverted !== "boolean") return false;
					break;
				case "params":
					if (
						!isPlainObject(fields.params) ||
						!portableJson(fields.params) ||
						!isTicks(fields.localTime)
					)
						return false;
					if (
						Object.hasOwn(fields, "keyframeIds") &&
						(!isPlainObject(fields.keyframeIds) ||
							(Object.getPrototypeOf(fields.keyframeIds) !== Object.prototype &&
								Object.getPrototypeOf(fields.keyframeIds) !== null) ||
							!Object.values(fields.keyframeIds).every(isNonEmptyString))
					)
						return false;
					break;
				case "delete-points":
					if (
						!Array.isArray(fields.pointIds) ||
						!fields.pointIds.every(isNonEmptyString)
					)
						return false;
					break;
				case "insert-point":
				case "append-point": {
					if (
						!isNonEmptyString(fields.pointId) ||
						!isTicks(fields.localTime) ||
						(fields.action === "insert-point" && !isTicks(fields.segmentIndex))
					)
						return false;
					if (
						fields.action === "insert-point" &&
						(Object.hasOwn(fields, "segmentStartPointId") ||
							Object.hasOwn(fields, "segmentEndPointId")) &&
						(!isNonEmptyString(fields.segmentStartPointId) ||
							!isNonEmptyString(fields.segmentEndPointId))
					)
						return false;
					for (const [value, keys] of [
						[fields.canvasPoint, ["x", "y"]],
						[fields.bounds, ["cx", "cy", "width", "height", "rotation"]],
					] as const) {
						if (
							!isPlainObject(value) ||
							Object.keys(value).length !== keys.length ||
							!keys.every(
								(key) =>
									typeof value[key] === "number" && Number.isFinite(value[key]),
							)
						)
							return false;
					}
					break;
				}
			}
			break;
		}
		case "timeline.set-effect": {
			if (
				!isNonEmptyString(fields.elementId) ||
				!isEffectOrTransitionSpec(fields.effect, false)
			)
				return false;
			break;
		}
		case "timeline.remove-effect": {
			if (
				!isNonEmptyString(fields.elementId) ||
				!isNonEmptyString(fields.effectId)
			)
				return false;
			break;
		}
		case "timeline.set-mask": {
			if (!isNonEmptyString(fields.elementId) || !isMaskSpec(fields.mask))
				return false;
			break;
		}
		case "timeline.remove-mask": {
			if (
				!isNonEmptyString(fields.elementId) ||
				!isNonEmptyString(fields.maskId)
			)
				return false;
			break;
		}
		case "timeline.set-animation":
		case "timeline.remove-animation": {
			if (
				!isNonEmptyString(fields.elementId) ||
				!isNonEmptyString(fields.propertyPath)
			)
				return false;
			if (
				kind === "timeline.set-animation" &&
				(!Array.isArray(fields.keyframes) ||
					!fields.keyframes.every(isJsonValue))
			)
				return false;
			break;
		}
		case "timeline.set-params": {
			if (!isNonEmptyString(fields.elementId) || !isPlainObject(fields.params))
				return false;
			if (
				fields.mode !== undefined &&
				fields.mode !== "merge" &&
				fields.mode !== "replace"
			)
				return false;
			if (
				fields.sourceTrackId !== undefined &&
				!isNonEmptyString(fields.sourceTrackId)
			)
				return false;
			if (
				!Object.values(fields.params).every(
					(value) => value === null || isParamValue(value),
				)
			)
				return false;
			break;
		}
		default:
			return false;
	}

	return true;
}

/** Parse without rewriting optional fields or defaulting payload content.
 * TS and Rust share non-empty business IDs and absent-or-typed optional
 * fields; opaque JSON values retain their declared payload semantics.
 */
export function parseTimelineEditCommand(
	input: unknown,
): TimelineEditCommand | null {
	return isTimelineEditCommand(input) ? { ...input } : null;
}
