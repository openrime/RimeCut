/**
 * TS timeline edit executors (Task 1.2) — the twin of the Rust
 * `rimecut-timeline/src/edit_exec.rs` slice, same command same
 * semantics. Pure functions over the same wire shapes: locate the
 * target scene's `scenePayload`, apply the edit, return the
 * re-encoded payload for commit. Rejections use the shared reason
 * slugs (`element-not-found`, `scene-not-found`, `payload-invalid`,
 * `kind-unsupported`) so the shared golden conformance compares equal
 * across hosts.
 *
 * The executor consumes `TimelineEditCommand`s and canonical-JSON
 * documents; it never touches sessions, revisions, or history.
 *
 * ## Role: TypeScript reference executor / conformance oracle (H8)
 *
 * Production hosts MUST inject the canonical Rust executor through
 * `editExecutor` (WASM in the Web worker, native in Tauri) — user edits
 * never route through this module. These functions are the TS reference
 * implementation: the oracle the shared conformance fixtures compare the
 * Rust executor against.
 *
 * It intentionally implements only the kinds it can mirror exactly and
 * rejects `timeline.edit-animation`, `timeline.resize`, `timeline.edit-retime`,
 * `timeline.edit-movement`, `timeline.edit-element`, `timeline.duplicate` and
 * `timeline.paste` with `kind-unsupported`, because canonical semantics for
 * those live in `rimecut-timeline`. Do not add new kinds here: extend the
 * Rust executor and the shared parity fixtures instead.
 */
import {
	parseTimelineEditCommand,
	type TimelineEditCommand,
} from "./timeline-command";
import type { ProjectRenderSettings } from "./project-document";

/** Only settings touched by the edit; null restores an absent render object. */
export interface TimelineProjectSettings {
	readonly durationMicroseconds?: number;
	readonly frameRateNumerator?: number;
	readonly frameRateDenominator?: number;
	readonly renderSettings?: ProjectRenderSettings | null;
}

/** Other scene payloads committed atomically with the primary edit. */
export interface TimelineRelatedSceneUpdate {
	readonly sceneId: string;
	readonly scenePayload: Record<string, unknown>;
}

export interface EditExecution {
	readonly status: "applied";
	readonly sceneId: string;
	readonly scenePayload: Record<string, unknown>;
	readonly relatedScenes?: readonly TimelineRelatedSceneUpdate[];
	readonly projectSettings?: TimelineProjectSettings;
}

export interface EditRejectionOutcome {
	readonly status: "rejected";
	readonly reason:
		| "element-not-found"
		| "scene-not-found"
		| "payload-invalid"
		| "kind-unsupported";
	readonly detail: string;
}

export type EditOutcome = EditExecution | EditRejectionOutcome;

/** Executor signature hosts inject into the in-memory engine. */
export type TimelineEditExecutorFn = (
	document: Record<string, unknown>,
	command: TimelineEditCommand,
) => Promise<EditOutcome>;

interface BaseElementShape {
	readonly id: string;
	startTime?: number;
	duration?: number;
	trimStart?: number;
	trimEnd?: number;
}

/**
 * Trim slice: set `startTime` / `duration` / `trimStart` / `trimEnd`
 * on one element; absent fields keep their current value (same
 * semantics as the SDK's `trim_element`). The payload is returned
 * re-encoded (plain JSON) for the session to commit.
 */
export function trimScenePayload(
	document: Record<string, unknown>,
	command: TimelineEditCommand,
	mapSourceSpan?: (
		element: Readonly<Record<string, unknown>>,
		clipTicks: number,
	) => number,
): EditOutcome {
	if (
		command.kind === "timeline.edit-animation" ||
		command.kind === "timeline.resize" ||
		command.kind === "timeline.edit-retime" ||
		command.kind === "timeline.edit-movement" ||
		command.kind === "timeline.edit-element"
	)
		return {
			status: "rejected",
			reason: parseTimelineEditCommand(command)
				? "kind-unsupported"
				: "payload-invalid",
			detail:
				"canonical Rust required for semantic animation, speed, movement and element execution",
		};
	if (
		command.kind === "timeline.duplicate" ||
		command.kind === "timeline.paste"
	)
		return {
			status: "rejected",
			reason: parseTimelineEditCommand(command)
				? "kind-unsupported"
				: "payload-invalid",
			detail:
				command.kind === "timeline.duplicate"
					? "Element duplication requires the canonical Rust timeline executor"
					: "Element paste requires the canonical Rust timeline executor",
		};
	if (command.kind === "timeline.batch")
		return executeBatch(document, command, mapSourceSpan);
	if (command.kind === "timeline.insert") {
		return insertElement(document, command);
	}
	if (command.kind === "timeline.delete") {
		return deleteElement(document, command);
	}
	if (command.kind === "timeline.move") {
		return moveElement(document, command);
	}
	if (command.kind === "timeline.split") {
		return splitElement(document, command, mapSourceSpan);
	}
	if (command.kind === "timeline.ripple-delete") {
		return rippleDelete(document, command);
	}
	if (command.kind === "timeline.add-track") {
		return addTrack(document, command);
	}
	if (command.kind === "timeline.remove-track") {
		return removeTrack(document, command);
	}
	if (command.kind === "timeline.set-track-state") {
		return setTrackState(document, command);
	}
	if (command.kind === "timeline.add-bookmark") {
		return addBookmark(document, command);
	}
	if (command.kind === "timeline.edit-bookmark") {
		return editBookmark(document, command);
	}
	if (command.kind === "timeline.set-transition") {
		return setTransition(document, command);
	}
	if (command.kind === "timeline.remove-transition") {
		return removeTransition(document, command);
	}
	if (command.kind === "timeline.edit-transition")
		return editTransition(document, command);
	if (command.kind === "timeline.edit-effect")
		return editEffect(document, command);
	if (command.kind === "timeline.edit-mask") return editMask(document, command);
	if (
		command.kind === "timeline.set-effect" ||
		command.kind === "timeline.set-mask"
	) {
		return elementScopedSet(document, command);
	}
	if (
		command.kind === "timeline.remove-effect" ||
		command.kind === "timeline.remove-mask"
	) {
		return elementScopedRemove(document, command);
	}
	if (command.kind === "timeline.set-animation") {
		return setAnimation(document, command);
	}
	if (command.kind === "timeline.remove-animation") {
		return removeAnimation(document, command);
	}
	if (command.kind === "timeline.set-params") {
		return setParams(document, command);
	}
	if (command.kind === "timeline.set-element-state") {
		return setElementState(document, command);
	}
	if (command.kind === "timeline.toggle-source-audio") {
		return toggleSourceAudio(document, command);
	}
	if (command.kind !== "timeline.trim") {
		// Unreachable for the frozen v1.1 kind set; kept as a guard
		// for future kinds added to the union before this executor
		// learns them.
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail:
				"executor slice supports trim/insert/delete/move/split/ripple-delete",
		};
	}
	const payload = command.payload;
	if (
		payload.ripplePolicy !== undefined &&
		payload.ripplePolicy !== "close" &&
		payload.ripplePolicy !== "leave"
	) {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid ripplePolicy",
		};
	}
	for (const field of [
		"startTime",
		"duration",
		"trimStart",
		"trimEnd",
	] as const) {
		const value = payload[field];
		if (value !== undefined && (typeof value !== "number" || value < 0)) {
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: `${field} must be non-negative ticks`,
			};
		}
	}
	const scene = findScenePayload(document, command.sceneId);
	if (!scene) {
		return {
			status: "rejected",
			reason: "scene-not-found",
			detail: `scene ${command.sceneId} not present in document`,
		};
	}
	const element = payload.sourceTrackId
		? findTrackById(scene, payload.sourceTrackId)?.elements.find(
				(entry) => entry.id === payload.elementId,
			)
		: findElement(scene, payload.elementId);
	if (!element) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${payload.elementId} not present in scene ${command.sceneId}`,
		};
	}
	const originalStart = Number(element.startTime ?? 0);
	const originalEnd = originalStart + Number(element.duration ?? 0);
	const draft = structuredClone(scene) as {
		tracks: {
			overlay: { elements: BaseElementShape[] }[];
			audio: { elements: BaseElementShape[] }[];
		};
	};
	const target = (
		payload.sourceTrackId
			? findTrackById(
					draft as unknown as Record<string, unknown>,
					payload.sourceTrackId,
				)?.elements.find((entry) => entry.id === payload.elementId)
			: findElement(
					draft as unknown as Record<string, unknown>,
					payload.elementId,
				)
	) as BaseElementShape | undefined;
	if (!target) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${payload.elementId} not present in draft`,
		};
	}
	if (payload.startTime !== undefined) target.startTime = payload.startTime;
	if (payload.duration !== undefined) target.duration = payload.duration;
	if (payload.trimStart !== undefined) target.trimStart = payload.trimStart;
	if (payload.trimEnd !== undefined) target.trimEnd = payload.trimEnd;
	if (payload.ripplePolicy === "close") {
		const nextEnd =
			Number(target.startTime ?? 0) + Number(target.duration ?? 0);
		const freedDuration = originalEnd - nextEnd;
		applyTrimRipple(
			draft as unknown as Record<string, unknown>,
			payload.elementId,
			originalEnd,
			freedDuration,
			payload.sourceTrackId,
		);
	}
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: draft as unknown as Record<string, unknown>,
	};
}

/**
 * Insert slice (Task 3.1): build the element from the wire spec and
 * place it explicitly (trackId + optional beforeElementId). Placement
 * auto-resolution stays a UI adapter concern.
 */
function insertElement(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.insert" },
): EditOutcome {
	if (command.kind !== "timeline.insert") {
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail: `executor slice supports timeline.insert, got ${command.kind}`,
		};
	}
	const payload = command.payload;
	if (payload.placement !== undefined)
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail:
				"Placement insertion requires the canonical Rust timeline executor",
		};
	if (!payload.trackId)
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "legacy insertion requires trackId",
		};
	const spec = payload.element;
	const scene = findScenePayload(document, command.sceneId);
	if (!scene) {
		return {
			status: "rejected",
			reason: "scene-not-found",
			detail: `scene ${command.sceneId} not present in document`,
		};
	}
	// Typed-required source fields per element kind.
	const element: Record<string, unknown> = {
		id: spec.id,
		name: spec.name ?? "",
		startTime: spec.startTime,
		duration: spec.duration,
		trimStart: spec.trimStart,
		trimEnd: spec.trimEnd,
		params: { ...spec.params },
		type: spec.type,
	};
	if (spec.sourceDuration !== undefined) {
		element.sourceDuration = spec.sourceDuration;
	}
	if (spec.type === "video" || spec.type === "image") {
		if (!spec.mediaId) {
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "mediaId is required for video/image elements",
			};
		}
		element.mediaId = spec.mediaId;
	} else if (spec.type === "audio") {
		if (spec.mediaId) {
			element.sourceType = "upload";
			element.mediaId = spec.mediaId;
		} else if (spec.sourceUrl) {
			element.sourceType = "library";
			element.sourceUrl = spec.sourceUrl;
		} else {
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "audio elements need mediaId or sourceUrl",
			};
		}
	} else if (
		!["text", "graphic", "effect", "template-clip"].includes(spec.type)
	) {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: `unknown element type ${spec.type}`,
		};
	}

	const draft = structuredClone(scene);
	const track = findTrack(draft, payload.trackId);
	if (!track) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `track ${payload.trackId} not present in scene ${command.sceneId}`,
		};
	}
	const elements = track.elements as Array<Record<string, unknown>>;
	if (elements.some((entry) => entry.id === spec.id)) {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: `duplicate element id ${spec.id}`,
		};
	}
	let insertAt = elements.length;
	if (payload.beforeElementId !== undefined) {
		const anchor = elements.findIndex(
			(entry) => entry.id === payload.beforeElementId,
		);
		if (anchor === -1) {
			return {
				status: "rejected",
				reason: "element-not-found",
				detail: `anchor ${payload.beforeElementId} not present`,
			};
		}
		insertAt = anchor;
	}
	elements.splice(insertAt, 0, element);
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: draft as unknown as Record<string, unknown>,
	};
}

function findTrack(
	scene: Record<string, unknown>,
	trackId: string,
): { elements: unknown[] } | undefined {
	const tracks = scene.tracks;
	if (typeof tracks !== "object" || tracks === null) return undefined;
	const { main, overlay, audio } = tracks as {
		main?: { id?: string; elements?: unknown[] };
		overlay?: Array<{ id?: string; elements?: unknown[] }>;
		audio?: Array<{ id?: string; elements?: unknown[] }>;
	};
	if (main?.id === trackId) return main as { elements: unknown[] };
	for (const track of [...(overlay ?? []), ...(audio ?? [])]) {
		if (track.id === trackId) return track as { elements: unknown[] };
	}
	return undefined;
}

/** Delete slice (Task 3.2): remove one element by id. */
function deleteElement(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.delete" },
): EditOutcome {
	if (command.kind !== "timeline.delete") {
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail: `executor slice supports timeline.delete, got ${command.kind}`,
		};
	}
	const scene = findScenePayload(document, command.sceneId);
	if (!scene) {
		return {
			status: "rejected",
			reason: "scene-not-found",
			detail: `scene ${command.sceneId} not present in document`,
		};
	}
	const element = findElement(scene, command.payload.elementId);
	if (!element) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${command.payload.elementId} not present`,
		};
	}
	if (!parseTimelineEditCommand(command))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid delete intent",
		};
	if (
		command.payload.sourceTrackId !== undefined &&
		findTrackWithElement(scene, command.payload.elementId)?.id !==
			command.payload.sourceTrackId
	)
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: "delete source track does not contain element",
		};
	if (!safeDeleteInterval(element))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid delete target interval",
		};
	const draft = structuredClone(scene) as {
		tracks: {
			main: { elements: Array<Record<string, unknown>> };
			overlay: Array<{ elements: Array<Record<string, unknown>> }>;
			audio: Array<{ elements: Array<Record<string, unknown>> }>;
		};
	};
	const groups = [
		draft.tracks.main,
		...draft.tracks.overlay,
		...draft.tracks.audio,
	];
	for (const group of groups) {
		const index = group.elements.findIndex(
			(entry) => entry.id === command.payload.elementId,
		);
		if (index !== -1) {
			group.elements.splice(index, 1);
			if (command.payload.removeConnectedTransitions === true) {
				const failure = removeDeletedTransitions(
					draft as unknown as Record<string, unknown>,
					command.payload.elementId,
				);
				if (failure) return failure;
			}
			return {
				status: "applied",
				sceneId: command.sceneId,
				scenePayload: draft as unknown as Record<string, unknown>,
			};
		}
	}
	return {
		status: "rejected",
		reason: "element-not-found",
		detail: `element ${command.payload.elementId} not present in draft`,
	};
}

/**
 * Move slice (Task 3.3): TIME semantics — optional startTime shift
 * plus cross-track placement at a list position. Track-type
 * compatibility mirrors the SDK move rules (video track accepts
 * video/image/template-clip; text/audio/graphic/effect tracks accept
 * only their own kind).
 */
function moveElement(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.move" },
): EditOutcome {
	if (command.kind !== "timeline.move") {
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail: `executor slice supports timeline.move, got ${command.kind}`,
		};
	}
	const payload = command.payload;
	if (
		payload.ripplePolicy !== undefined &&
		payload.ripplePolicy !== "close" &&
		payload.ripplePolicy !== "leave"
	) {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "ripplePolicy must be close or leave",
		};
	}
	const scene = findScenePayload(document, command.sceneId);
	if (!scene) {
		return {
			status: "rejected",
			reason: "scene-not-found",
			detail: `scene ${command.sceneId} not present in document`,
		};
	}
	const element = findElement(scene, payload.elementId);
	if (!element) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${payload.elementId} not present`,
		};
	}
	if (
		payload.sourceTrackId !== undefined &&
		findTrackWithElement(scene, payload.elementId)?.id !== payload.sourceTrackId
	) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: "source track does not contain element",
		};
	}
	const target = findTrack(scene, payload.toTrackId);
	if (!target) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `track ${payload.toTrackId} not present in scene ${command.sceneId}`,
		};
	}
	// Track-type compatibility (SDK move_element rules).
	const kind = String(element.type);
	const trackKind = scene.tracks
		? trackKindOf(scene, payload.toTrackId)
		: undefined;
	const compatible =
		trackKind === "video"
			? ["video", "image", "template-clip"].includes(kind)
			: trackKind === "graphic"
				? ["graphic", "sticker", "gauge"].includes(kind)
				: trackKind === kind;
	if (!compatible) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element type ${kind} is incompatible with track ${payload.toTrackId} (${trackKind ?? "unknown"})`,
		};
	}

	const draft = structuredClone(scene) as {
		tracks: {
			main: { id?: string; elements: Array<Record<string, unknown>> };
			overlay: Array<{ id?: string; elements: Array<Record<string, unknown>> }>;
			audio: Array<{ id?: string; elements: Array<Record<string, unknown>> }>;
		};
	};
	// Capture the original placement before the existing move mutates it.
	// A close ripple only applies when the target remains on this track.
	let moved: Record<string, unknown> | undefined;
	let originalTrackId: string | undefined;
	let originalStart: number | undefined;
	let originalEnd: number | undefined;
	const groups = [
		draft.tracks.main,
		...draft.tracks.overlay,
		...draft.tracks.audio,
	];
	for (const group of groups) {
		const index = group.elements.findIndex(
			(entry) => entry.id === payload.elementId,
		);
		if (index !== -1) {
			[moved] = group.elements.splice(index, 1);
			const startTime = moved.startTime;
			const duration = moved.duration;
			if (typeof startTime === "number" && typeof duration === "number") {
				originalTrackId = group.id;
				originalStart = startTime;
				originalEnd = startTime + duration;
			}
			break;
		}
	}
	if (!moved) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${payload.elementId} not present in draft`,
		};
	}
	if (payload.startTime !== undefined) moved.startTime = payload.startTime;
	const targetGroup =
		draft.tracks.main.id === payload.toTrackId
			? draft.tracks.main
			: [...draft.tracks.overlay, ...draft.tracks.audio].find(
					(track) => track.id === payload.toTrackId,
				);
	if (!targetGroup) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `track ${payload.toTrackId} not present in draft`,
		};
	}
	const insertAt = Math.min(
		payload.position ?? Number.POSITIVE_INFINITY,
		targetGroup.elements.length,
	);
	targetGroup.elements.splice(insertAt, 0, moved);
	if (
		payload.ripplePolicy === "close" &&
		originalTrackId === targetGroup.id &&
		originalStart !== undefined &&
		originalEnd !== undefined &&
		typeof moved.startTime === "number" &&
		typeof moved.duration === "number"
	) {
		const newEnd = moved.startTime + moved.duration;
		const freedSpan = originalEnd - newEnd;
		if (freedSpan > 0) {
			for (const entry of targetGroup.elements) {
				const startTime = entry.startTime;
				if (
					entry.id !== payload.elementId &&
					typeof startTime === "number" &&
					startTime >= originalEnd
				) {
					entry.startTime = startTime - freedSpan;
				}
			}
		}
	}
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: draft as unknown as Record<string, unknown>,
	};
}

/** Track kind from its `type` field, tolerating the main-track shape. */
function trackKindOf(
	scene: Record<string, unknown>,
	trackId: string,
): string | undefined {
	const track = findTrack(scene, trackId) as { type?: unknown } | undefined;
	return typeof track?.type === "string" ? track.type : undefined;
}

/**
 * Split slice (Task 3.4): split one element at an absolute timeline
 * tick into left/right halves using the host's canonical retime mapping;
 * snap-once discipline — the right source span derives from
 * total − left). The right half's id is deterministic
 * (`{id}::split-right`) for replay parity across hosts.
 */
function splitElement(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.split" },
	mapSourceSpan?: (
		element: Readonly<Record<string, unknown>>,
		clipTicks: number,
	) => number,
): EditOutcome {
	if (command.kind !== "timeline.split") {
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail: `executor slice supports timeline.split, got ${command.kind}`,
		};
	}
	const payload = command.payload;
	const scene = findScenePayload(document, command.sceneId);
	if (!scene) {
		return {
			status: "rejected",
			reason: "scene-not-found",
			detail: `scene ${command.sceneId} not present in document`,
		};
	}
	const element = findElement(scene, payload.elementId);
	if (!element) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${payload.elementId} not present`,
		};
	}
	if (!parseTimelineEditCommand(command))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid split payload",
		};
	if (
		payload.sourceTrackId !== undefined &&
		findTrackWithElement(scene, payload.elementId)?.id !== payload.sourceTrackId
	)
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: "split source track does not contain element",
		};
	const rightId = payload.rightElementId ?? `${payload.elementId}::split-right`;
	const retainSide = payload.retainSide ?? "both";
	if (findElement(scene, rightId))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "split right element ID already exists",
		};
	const sourceAwareIntent =
		payload.sourceTrackId !== undefined ||
		payload.rightElementId !== undefined ||
		payload.retainSide !== undefined;
	if (
		sourceAwareIntent &&
		((element.animations &&
			typeof element.animations === "object" &&
			Object.keys(element.animations).length > 0) ||
			(Array.isArray(element.movements) && element.movements.length > 0))
	) {
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail: "Animated split requires the canonical Rust timeline executor",
		};
	}
	const startTime = Number(element.startTime ?? 0);
	const duration = Number(element.duration ?? 0);
	const effectiveEnd = startTime + duration;
	const splitAt = payload.splitAtTime;
	if (splitAt <= startTime || splitAt >= effectiveEnd) {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: `splitAtTime ${splitAt} must lie strictly inside [${startTime}, ${effectiveEnd})`,
		};
	}
	const leftDuration = splitAt - startTime;
	const rightDuration = effectiveEnd - splitAt;
	const trimStart = Number(element.trimStart ?? 0);
	const trimEnd = Number(element.trimEnd ?? 0);
	let leftSourceSpan = leftDuration;
	let totalSourceSpan = duration;
	try {
		if (mapSourceSpan) {
			leftSourceSpan = Math.round(mapSourceSpan(element, leftDuration));
			totalSourceSpan = Math.round(mapSourceSpan(element, duration));
		} else if (
			(element.type === "video" || element.type === "audio") &&
			element.retime !== undefined
		) {
			const config = element.retime as { mode?: unknown; rate?: unknown };
			if (config.mode === "curve")
				return {
					status: "rejected",
					reason: "kind-unsupported",
					detail:
						"Curve splitting requires the host canonical source-time mapping",
				};
			const rate =
				typeof config.rate === "number" &&
				Number.isFinite(config.rate) &&
				config.rate > 0
					? Math.max(0.01, Math.min(5, config.rate))
					: 1;
			leftSourceSpan = Math.round(leftDuration * rate);
			totalSourceSpan = Math.round(duration * rate);
		}
		if (
			sourceAwareIntent &&
			(element.type === "video" || element.type === "audio") &&
			typeof element.sourceDuration === "number"
		)
			totalSourceSpan = element.sourceDuration - trimStart - trimEnd;
		if (
			!Number.isSafeInteger(leftSourceSpan) ||
			!Number.isSafeInteger(totalSourceSpan) ||
			leftSourceSpan < 0 ||
			totalSourceSpan < leftSourceSpan
		)
			throw new Error("Invalid retimed source span");
	} catch (error) {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: error instanceof Error ? error.message : String(error),
		};
	}
	const leftTrimEnd = trimEnd + totalSourceSpan - leftSourceSpan;
	const rightTrimStart = trimStart + leftSourceSpan;

	const draft = structuredClone(scene) as {
		tracks: {
			main: { elements: Array<Record<string, unknown>> };
			overlay: Array<{ elements: Array<Record<string, unknown>> }>;
			audio: Array<{ elements: Array<Record<string, unknown>> }>;
		};
	};
	const groups = [
		draft.tracks.main,
		...draft.tracks.overlay,
		...draft.tracks.audio,
	];
	for (const group of groups) {
		const index = group.elements.findIndex(
			(entry) => entry.id === payload.elementId,
		);
		if (index === -1) continue;
		const original = group.elements[index];
		const name = String(original.name ?? "");
		const left = {
			...original,
			duration: leftDuration,
			trimEnd: leftTrimEnd,
			name: `${name} (left)`,
		};
		const right = {
			...original,
			id: rightId,
			startTime: splitAt,
			duration: rightDuration,
			trimStart: rightTrimStart,
			name: `${name} (right)`,
		};
		group.elements.splice(
			index,
			1,
			...(retainSide === "left"
				? [left]
				: retainSide === "right"
					? [right]
					: [left, right]),
		);
		return {
			status: "applied",
			sceneId: command.sceneId,
			scenePayload: draft as unknown as Record<string, unknown>,
		};
	}
	return {
		status: "rejected",
		reason: "element-not-found",
		detail: `element ${payload.elementId} not present in draft`,
	};
}

/**
 * Ripple-delete slice (Task 3.5): remove one element and apply the
 * gap policy — `close` pulls later same-track elements back by the
 * deleted span (start-to-start), `leave` keeps positions.
 */
function rippleDelete(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.ripple-delete" },
): EditOutcome {
	const payload = command.payload;
	if (payload.gapPolicy !== "close" && payload.gapPolicy !== "leave") {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "gapPolicy must be close or leave",
		};
	}
	const scene = findScenePayload(document, command.sceneId);
	if (!scene) {
		return {
			status: "rejected",
			reason: "scene-not-found",
			detail: `scene ${command.sceneId} not present in document`,
		};
	}
	const element = findElement(scene, payload.elementId);
	if (!element) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${payload.elementId} not present`,
		};
	}
	if (!parseTimelineEditCommand(command))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid ripple-delete intent",
		};
	if (
		payload.sourceTrackId !== undefined &&
		findTrackWithElement(scene, payload.elementId)?.id !== payload.sourceTrackId
	)
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: "delete source track does not contain element",
		};
	if (!safeDeleteInterval(element))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid delete target interval",
		};
	const removedStart = Number(element.startTime ?? 0);
	const span = Number(element.duration ?? 0);
	const closing = payload.gapPolicy === "close";

	const draft = structuredClone(scene) as {
		tracks: {
			main: { elements: Array<Record<string, unknown>> };
			overlay: Array<{ elements: Array<Record<string, unknown>> }>;
			audio: Array<{ elements: Array<Record<string, unknown>> }>;
		};
	};
	const groups = [
		draft.tracks.main,
		...draft.tracks.overlay,
		...draft.tracks.audio,
	];
	for (const group of groups) {
		const index = group.elements.findIndex(
			(entry) => entry.id === payload.elementId,
		);
		if (index === -1) continue;
		group.elements.splice(index, 1);
		if (payload.removeConnectedTransitions === true) {
			const failure = removeDeletedTransitions(
				draft as unknown as Record<string, unknown>,
				payload.elementId,
			);
			if (failure) return failure;
		}
		if (closing) {
			for (const entry of group.elements) {
				if (!safeDeleteInterval(entry))
					return {
						status: "rejected",
						reason: "payload-invalid",
						detail: "invalid ripple delete interval",
					};
				if (Number(entry.startTime ?? 0) >= removedStart) {
					if (Number(entry.startTime) - span < 0)
						return {
							status: "rejected",
							reason: "payload-invalid",
							detail: "ripple delete would produce a negative tick",
						};
					entry.startTime = Number(entry.startTime) - span;
				}
			}
		}
		return {
			status: "applied",
			sceneId: command.sceneId,
			scenePayload: draft as unknown as Record<string, unknown>,
		};
	}
	return {
		status: "rejected",
		reason: "element-not-found",
		detail: `element ${payload.elementId} not present in draft`,
	};
}

function removeDeletedTransitions(
	scene: Record<string, unknown>,
	elementId: string,
): EditRejectionOutcome | undefined {
	for (const track of trackGroups(scene)) {
		const raw = findTrack(scene, track.id) as unknown as Record<
			string,
			unknown
		>;
		if (raw.transitions === undefined) continue;
		if (
			!Array.isArray(raw.transitions) ||
			raw.transitions.some(
				(transition) =>
					typeof transition !== "object" ||
					transition === null ||
					Array.isArray(transition),
			)
		)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "transitions must be an array of objects",
			};
		raw.transitions = raw.transitions.filter(
			(transition) =>
				transition.elementAId !== elementId &&
				transition.elementBId !== elementId,
		);
	}
	return undefined;
}

function safeDeleteInterval(element: Record<string, unknown>): boolean {
	return (
		Number.isSafeInteger(element.startTime) &&
		Number.isSafeInteger(element.duration) &&
		Number(element.startTime) >= 0 &&
		Number(element.duration) >= 0 &&
		Number.isSafeInteger(Number(element.startTime) + Number(element.duration))
	);
}

function validRippleScene(scene: Record<string, unknown>): boolean {
	const tracks = scene.tracks;
	if (!tracks || typeof tracks !== "object" || Array.isArray(tracks))
		return false;
	const value = tracks as Record<string, unknown>;
	if (
		(value.overlay !== undefined && !Array.isArray(value.overlay)) ||
		(value.audio !== undefined && !Array.isArray(value.audio))
	)
		return false;
	const groups = [
		value.main,
		...(Array.isArray(value.overlay) ? value.overlay : []),
		...(Array.isArray(value.audio) ? value.audio : []),
	];
	return groups.every((track) => {
		if (!track || typeof track !== "object" || Array.isArray(track))
			return false;
		const elements = (track as Record<string, unknown>).elements;
		return (
			Array.isArray(elements) &&
			elements.every(
				(element) =>
					element &&
					typeof element === "object" &&
					!Array.isArray(element) &&
					safeDeleteInterval(element),
			)
		);
	});
}

type DecodedScene =
	| {
			decoded: true;
			scene: Record<string, unknown>;
			draft: Record<string, unknown>;
	  }
	| { decoded: false; rejection: EditRejectionOutcome };

function decodeScene(
	document: Record<string, unknown>,
	sceneId: string,
): DecodedScene {
	const scene = findScenePayload(document, sceneId);
	if (!scene) {
		return {
			decoded: false,
			rejection: {
				status: "rejected",
				reason: "scene-not-found",
				detail: `scene ${sceneId} not present in document`,
			},
		};
	}
	return { decoded: true, scene, draft: structuredClone(scene) };
}

/** Add-track slice (v1.2): video lands on overlay, audio on audio. */
function addTrack(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.add-track" },
): EditOutcome {
	const payload = command.payload;
	if (payload.placement !== undefined) {
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail:
				"Default track placement requires the canonical Rust timeline executor",
		};
	}
	const groups = decodeScene(document, command.sceneId);
	if (!groups.decoded) return groups.rejection;
	const draft = groups.draft as {
		tracks: {
			overlay: Array<Record<string, unknown>>;
			audio: Array<Record<string, unknown>>;
		};
	};
	const targetKey = payload.type === "audio" ? "audio" : "overlay";
	draft.tracks[targetKey] ??= [];
	const target = draft.tracks[targetKey];
	if (findTrack(groups.draft, payload.trackId)) {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: `track ${payload.trackId} already exists`,
		};
	}
	if (
		payload.displayIndex !== undefined &&
		(!Number.isSafeInteger(payload.displayIndex) || payload.displayIndex < 0)
	) {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "displayIndex must be nonnegative integer",
		};
	}
	const displayPlacement = payload.displayIndex !== undefined;
	const track = {
		type: payload.type,
		id: payload.trackId,
		name: payload.name ?? "Track",
		...(!displayPlacement ||
		payload.type === "video" ||
		payload.type === "audio"
			? { muted: false }
			: {}),
		...(!displayPlacement || payload.type !== "audio" ? { hidden: false } : {}),
		elements: [],
	};
	const index =
		payload.displayIndex === undefined
			? target.length
			: Math.max(
					0,
					Math.min(
						payload.type === "audio"
							? payload.displayIndex - draft.tracks.overlay.length - 1
							: payload.displayIndex,
						target.length,
					),
				);
	target.splice(index, 0, track);
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: draft as unknown as Record<string, unknown>,
	};
}

/** Minimal raw-state reference for the shared all-kind parity matrix. */
function setTrackState(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.set-track-state" },
): EditOutcome {
	if (!parseTimelineEditCommand(command)) {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid track state intent",
		};
	}
	const scene = findScenePayload(document, command.sceneId);
	if (!scene) {
		return {
			status: "rejected",
			reason: "scene-not-found",
			detail: `scene ${command.sceneId} not present in document`,
		};
	}
	const payload = command.payload;
	const track = findTrack(scene, payload.trackId) as
		| Record<string, unknown>
		| undefined;
	if (!track) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `track ${payload.trackId} does not exist`,
		};
	}
	const supportsMuted = track.type === "video" || track.type === "audio";
	const supportsHidden =
		track.type === "video" ||
		track.type === "text" ||
		track.type === "graphic" ||
		track.type === "effect";
	if (
		(payload.muted !== undefined && !supportsMuted) ||
		(payload.hidden !== undefined && !supportsHidden)
	) {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: `track ${payload.trackId} does not support the supplied state`,
		};
	}
	const draft = structuredClone(scene);
	const target = findTrack(draft, payload.trackId) as Record<string, unknown>;
	if (payload.muted !== undefined) target.muted = payload.muted;
	if (payload.hidden !== undefined) target.hidden = payload.hidden;
	return { status: "applied", sceneId: command.sceneId, scenePayload: draft };
}

/** Raw state reference: capability checks precede all draft mutations. */
function setElementState(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.set-element-state" },
): EditOutcome {
	if (!parseTimelineEditCommand(command))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid element state intent",
		};
	const scene = findScenePayload(document, command.sceneId);
	if (!scene)
		return {
			status: "rejected",
			reason: "scene-not-found",
			detail: `scene ${command.sceneId} not present in document`,
		};
	const { elementId, sourceTrackId, hidden, isSourceAudioEnabled } =
		command.payload;
	const track =
		sourceTrackId === undefined
			? findTrackWithElement(scene, elementId)
			: findTrackById(scene, sourceTrackId);
	const targets = track?.elements.filter((element) => element.id === elementId);
	if (!track || !targets?.length)
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${elementId} not present in the requested track`,
		};
	for (const target of targets) {
		const supportsHidden =
			target.type === "video" ||
			target.type === "image" ||
			target.type === "text" ||
			target.type === "sticker" ||
			target.type === "gauge" ||
			target.type === "graphic";
		if (
			(hidden !== undefined && !supportsHidden) ||
			(isSourceAudioEnabled !== undefined && target.type !== "video")
		)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: `element ${elementId} does not support the supplied state`,
			};
	}
	const draft = structuredClone(scene);
	const draftTrack = findTrackById(draft, track.id);
	if (!draftTrack)
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `track ${track.id} not present`,
		};
	for (const target of draftTrack.elements) {
		if (target.id !== elementId) continue;
		if (hidden !== undefined) target.hidden = hidden;
		if (isSourceAudioEnabled !== undefined)
			target.isSourceAudioEnabled = isSourceAudioEnabled;
	}
	return { status: "applied", sceneId: command.sceneId, scenePayload: draft };
}

/** Recovery-only reference; canonical Rust owns extraction and audio placement. */
function toggleSourceAudio(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.toggle-source-audio" },
): EditOutcome {
	if (!parseTimelineEditCommand(command))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid source audio intent",
		};
	const scene = findScenePayload(document, command.sceneId);
	if (!scene)
		return {
			status: "rejected",
			reason: "scene-not-found",
			detail: `scene ${command.sceneId} not present in document`,
		};
	const { elementId, sourceTrackId } = command.payload;
	const track = findTrackById(scene, sourceTrackId);
	const targets = track?.elements.filter((element) => element.id === elementId);
	if (!targets?.length)
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${elementId} not present in the requested track`,
		};
	if (targets.some((target) => target.type !== "video"))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "source audio requires video elements",
		};
	if (targets[0].isSourceAudioEnabled !== false)
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail:
				"Source audio extraction requires the canonical Rust timeline executor",
		};
	const draft = structuredClone(scene);
	const draftTrack = findTrackById(draft, sourceTrackId);
	if (!draftTrack)
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `track ${sourceTrackId} not present`,
		};
	for (const target of draftTrack.elements) {
		if (target.id === elementId) target.isSourceAudioEnabled = true;
	}
	return { status: "applied", sceneId: command.sceneId, scenePayload: draft };
}

/** Remove-track slice (v1.2): non-main tracks only. */
function removeTrack(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.remove-track" },
): EditOutcome {
	const groups = decodeScene(document, command.sceneId);
	if (!groups.decoded) return groups.rejection;
	const draft = groups.draft as {
		tracks: {
			main: { id?: string };
			overlay: Array<Record<string, unknown>>;
			audio: Array<Record<string, unknown>>;
		};
	};
	const { trackId } = command.payload;
	if (draft.tracks.main.id === trackId) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `track ${trackId} is the main track and cannot be removed`,
		};
	}
	const before = draft.tracks.overlay.length + draft.tracks.audio.length;
	draft.tracks.overlay = draft.tracks.overlay.filter(
		(track) => track.id !== trackId,
	);
	draft.tracks.audio = draft.tracks.audio.filter(
		(track) => track.id !== trackId,
	);
	if (draft.tracks.overlay.length + draft.tracks.audio.length === before) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `track ${trackId} does not exist`,
		};
	}
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: draft as unknown as Record<string, unknown>,
	};
}

/** Raw-tick reference parity; shared Rust owns rational frame snapping. */
function editBookmark(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.edit-bookmark" },
): EditOutcome {
	if (!parseTimelineEditCommand(command))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid bookmark intent",
		};
	const payload = command.payload;
	if (payload.snapToFrame === true)
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail:
				"Frame-snapped bookmark edits require the canonical Rust timeline executor",
		};
	const decoded = decodeScene(document, command.sceneId);
	if (!decoded.decoded) return decoded.rejection;
	const draft = decoded.draft as unknown as Record<string, unknown>;
	const raw = draft.bookmarks;
	const ticks = (value: unknown) =>
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
	if (
		!Array.isArray(raw) ||
		raw.some(
			(value) =>
				!value ||
				typeof value !== "object" ||
				Array.isArray(value) ||
				!ticks(value.time) ||
				["note", "color"].some(
					(key) =>
						value[key] !== undefined &&
						value[key] !== null &&
						typeof value[key] !== "string",
				) ||
				(value.duration !== undefined &&
					value.duration !== null &&
					!ticks(value.duration)),
		)
	)
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid bookmark array",
		};
	const bookmarks = raw as Record<string, unknown>[];
	const index = bookmarks.findIndex(
		(bookmark) => bookmark.time === payload.time,
	);
	if (index < 0 && payload.action !== "toggle")
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: "bookmark not found",
		};
	if (payload.action === "toggle") {
		if (index >= 0) bookmarks.splice(index, 1);
		else {
			bookmarks.push({ time: payload.time });
			bookmarks.sort(
				(first, second) => Number(first.time) - Number(second.time),
			);
		}
	} else if (payload.action === "remove") {
		draft.bookmarks = bookmarks.filter(
			(bookmark) => bookmark.time !== payload.time,
		);
	} else if (payload.action === "update") {
		for (const [key, value] of Object.entries(payload.updates ?? {})) {
			if (value === null) delete bookmarks[index][key];
			else bookmarks[index][key] = value;
		}
	} else {
		bookmarks[index].time = payload.toTime;
		bookmarks.sort((first, second) => Number(first.time) - Number(second.time));
	}
	return { status: "applied", sceneId: command.sceneId, scenePayload: draft };
}

/** Add-bookmark slice (v1.2): one bookmark per unique tick. */
function addBookmark(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.add-bookmark" },
): EditOutcome {
	const groups = decodeScene(document, command.sceneId);
	if (!groups.decoded) return groups.rejection;
	const draft = groups.draft as { bookmarks?: Array<Record<string, unknown>> };
	const bookmarks = draft.bookmarks ?? [];
	if (
		bookmarks.some((bookmark) => Number(bookmark.time) === command.payload.time)
	) {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: `a bookmark already exists at ${command.payload.time}`,
		};
	}
	// Wire field is `label`; the persisted Bookmark field is `note`.
	bookmarks.push({
		time: command.payload.time,
		note: command.payload.label ?? null,
	});
	draft.bookmarks = bookmarks;
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: draft as unknown as Record<string, unknown>,
	};
}

function videoTracksOf(
	draft: Record<string, unknown>,
): Array<Record<string, unknown>> {
	const tracks = draft.tracks as
		| {
				main: Record<string, unknown>;
				overlay: Array<Record<string, unknown>>;
		  }
		| undefined;
	if (!tracks) return [];
	return [tracks.main, ...(tracks.overlay ?? [])].filter(
		(track) => track.type === "video",
	);
}

function trackHoldingElement(
	scene: Record<string, unknown>,
	elementId: string,
): Record<string, unknown> | undefined {
	const element = findElement(scene, elementId);
	if (!element) return undefined;
	const tracks = scene.tracks as
		| {
				main: Record<string, unknown>;
				overlay: Array<Record<string, unknown>>;
				audio: Array<Record<string, unknown>>;
		  }
		| undefined;
	if (!tracks) return undefined;
	const groups = [
		tracks.main,
		...(tracks.overlay ?? []),
		...(tracks.audio ?? []),
	];
	return groups.find((group) =>
		(group.elements as Array<{ id?: string }> | undefined)?.some(
			(entry) => entry.id === elementId,
		),
	);
}

/** Set-transition slice (v1.2): same video track, adjacent pair. */
function setTransition(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.set-transition" },
): EditOutcome {
	const payload = command.payload;
	const groups = decodeScene(document, command.sceneId);
	if (!groups.decoded) return groups.rejection;
	const { scene, draft } = groups;
	const aTrack = trackHoldingElement(scene, payload.elementAId);
	const bTrack = trackHoldingElement(scene, payload.elementBId);
	if (!aTrack || aTrack !== bTrack || aTrack.type !== "video") {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `elements ${payload.elementAId}/${payload.elementBId} must be adjacent on the same video track`,
		};
	}
	const elements = (aTrack.elements as Array<{ id?: string }>) ?? [];
	const aIndex = elements.findIndex((e) => e.id === payload.elementAId);
	const bIndex = elements.findIndex((e) => e.id === payload.elementBId);
	if (aIndex === -1 || bIndex !== aIndex + 1) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `elements ${payload.elementAId}/${payload.elementBId} must be adjacent`,
		};
	}
	const track = videoTracksOf(draft).find(
		(candidate) => candidate.id === aTrack.id,
	);
	if (!track) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `track ${String(aTrack.id)} vanished in draft`,
		};
	}
	track.transitions ??= [];
	const transitions = track.transitions as Array<Record<string, unknown>>;
	const spec = command.payload.transition;
	const rest = transitions.filter(
		(transition) =>
			!(
				transition.elementAId === payload.elementAId &&
				transition.elementBId === payload.elementBId
			),
	);
	rest.push({
		id: spec.id,
		type: spec.type,
		duration: spec.duration,
		params: { ...(spec.params ?? {}) },
		enabled: spec.enabled ?? true,
		elementAId: payload.elementAId,
		elementBId: payload.elementBId,
	});
	track.transitions = rest;
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: draft,
	};
}

/** Remove-transition slice (v1.2). */
function removeTransition(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.remove-transition" },
): EditOutcome {
	const payload = command.payload;
	const groups = decodeScene(document, command.sceneId);
	if (!groups.decoded) return groups.rejection;
	const { draft } = groups;
	let removed = false;
	for (const track of videoTracksOf(draft)) {
		const transitions = track.transitions as
			| Array<Record<string, unknown>>
			| undefined;
		if (!transitions) continue;
		const before = transitions.length;
		const remaining: Array<Record<string, unknown>> = transitions.filter(
			(transition) =>
				!(
					transition.elementAId === payload.elementAId &&
					transition.elementBId === payload.elementBId
				),
		);
		track.transitions = remaining;
		if (remaining.length < before) removed = true;
	}
	if (!removed) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `no transition between ${payload.elementAId} and ${payload.elementBId}`,
		};
	}
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: draft,
	};
}

type TransitionEditCommand = Extract<
	TimelineEditCommand,
	{ kind: "timeline.edit-transition" }
>;

function editTransition(
	document: Record<string, unknown>,
	command: TransitionEditCommand,
): EditOutcome {
	if (!parseTimelineEditCommand(command))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid transition intent",
		};
	const payload = command.payload;
	if (
		payload.action === "apply" ||
		((payload.action === "change-type" ||
			payload.action === "set-duration" ||
			payload.action === "set-params" ||
			payload.action === "remove") &&
			payload.target.mode === "first-match") ||
		(payload.action === "set-duration" && payload.policy !== "direct")
	)
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail:
				"canonical Rust required for automatic transition selection or duration policy",
		};
	const groups = decodeScene(document, command.sceneId);
	if (!groups.decoded) return groups.rejection;
	const { scene, draft } = groups;
	if (payload.action === "add") {
		const track = findTrackById(scene, payload.sourceTrackId);
		if (!track || track.type !== "video")
			return {
				status: "rejected",
				reason: "element-not-found",
				detail: "transition source track not found",
			};
		const a = track.elements.find((entry) => entry.id === payload.elementAId);
		const b = track.elements.find((entry) => entry.id === payload.elementBId);
		const supported = (entry: Record<string, unknown> | undefined) =>
			entry !== undefined &&
			["video", "image", "template-clip"].includes(String(entry.type));
		if (
			!a ||
			!b ||
			!supported(a) ||
			!supported(b) ||
			!validTransitionElementPair(a, b)
		)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "transition endpoints invalid",
			};
		const rawTrack = rawTrackById(draft, payload.sourceTrackId);
		if (!rawTrack)
			return {
				status: "rejected",
				reason: "element-not-found",
				detail: "transition source track vanished",
			};
		if (
			rawTrack.transitions !== undefined &&
			!Array.isArray(rawTrack.transitions)
		)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "transition list invalid",
			};
		const transitions = Array.isArray(rawTrack.transitions)
			? rawTrack.transitions
			: [];
		if (
			transitions.some(
				(entry) =>
					isPlainRecordValue(entry) && entry.id === payload.transitionId,
			)
		)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "duplicate transition id",
			};
		rawTrack.transitions = [
			...transitions,
			{
				id: payload.transitionId,
				type: payload.type,
				params: structuredClone(payload.params),
				duration: payload.duration,
				enabled: true,
				elementAId: payload.elementAId,
				elementBId: payload.elementBId,
			},
		];
		return { status: "applied", sceneId: command.sceneId, scenePayload: draft };
	}
	const target = payload.target;
	if (target.mode !== "exact")
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail: "canonical Rust required for automatic transition targeting",
		};
	const track = findTrackById(scene, target.sourceTrackId);
	if (!track || track.type !== "video")
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: "transition source track not found",
		};
	const rawTrack = rawTrackById(draft, target.sourceTrackId);
	if (!rawTrack)
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: "transition source track vanished",
		};
	if (
		rawTrack.transitions !== undefined &&
		!Array.isArray(rawTrack.transitions)
	)
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "transition list invalid",
		};
	const transitions = Array.isArray(rawTrack.transitions)
		? rawTrack.transitions
		: [];
	const matches = transitions.filter(
		(entry): entry is Record<string, unknown> =>
			isPlainRecordValue(entry) && entry.id === target.transitionId,
	);
	if (matches.length === 0)
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: "transition not found",
		};
	if (
		payload.action !== "remove" &&
		!matches.every((entry) => validExistingTransition(entry, track))
	)
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "transition record invalid",
		};
	if (payload.action === "change-type") {
		if (matches[0].type === payload.type)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "transition type unchanged",
			};
		for (const entry of matches) {
			entry.type = payload.type;
			entry.params = structuredClone(payload.params);
		}
	} else if (payload.action === "set-duration") {
		for (const entry of matches) entry.duration = payload.duration;
	} else if (payload.action === "set-params") {
		for (const entry of matches) entry.params = structuredClone(payload.params);
	} else {
		rawTrack.transitions = transitions.filter(
			(entry) => !isPlainRecordValue(entry) || entry.id !== target.transitionId,
		);
	}
	return { status: "applied", sceneId: command.sceneId, scenePayload: draft };
}

function validTransitionElementPair(
	a: Record<string, unknown>,
	b: Record<string, unknown>,
): boolean {
	const valid = (entry: Record<string, unknown>) =>
		typeof entry.startTime === "number" &&
		Number.isSafeInteger(entry.startTime) &&
		entry.startTime >= 0 &&
		typeof entry.duration === "number" &&
		Number.isSafeInteger(entry.duration) &&
		entry.duration >= 0 &&
		entry.startTime + entry.duration <= Number.MAX_SAFE_INTEGER;
	return valid(a) && valid(b) && a.id !== b.id;
}

function validExistingTransition(
	entry: Record<string, unknown>,
	track: SceneTrack,
): boolean {
	if (
		!isNonEmptyStringValue(entry.id) ||
		!isNonEmptyStringValue(entry.type) ||
		typeof entry.duration !== "number" ||
		!Number.isSafeInteger(entry.duration) ||
		entry.duration < 0 ||
		!isNonEmptyStringValue(entry.elementAId) ||
		!isNonEmptyStringValue(entry.elementBId) ||
		entry.elementAId === entry.elementBId ||
		(entry.enabled !== undefined && typeof entry.enabled !== "boolean") ||
		(entry.params !== undefined && !isPlainRecordValue(entry.params))
	)
		return false;
	const a = track.elements.find((element) => element.id === entry.elementAId);
	const b = track.elements.find((element) => element.id === entry.elementBId);
	return (
		!!a &&
		!!b &&
		["video", "image", "template-clip"].includes(String(a.type)) &&
		["video", "image", "template-clip"].includes(String(b.type)) &&
		validTransitionElementPair(a, b)
	);
}

function isNonEmptyStringValue(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}
function isPlainRecordValue(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Complete raw effects only: no registry defaults or animation evaluation.
 * Effect-keyframe channel governance belongs to the animation stage. */
function editEffect(
	document: Record<string, unknown>,
	command: Extract<TimelineEditCommand, { kind: "timeline.edit-effect" }>,
): EditOutcome {
	if (!parseTimelineEditCommand(command))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid effect intent",
		};
	const scene = findScenePayload(document, command.sceneId);
	if (!scene)
		return {
			status: "rejected",
			reason: "scene-not-found",
			detail: `scene ${command.sceneId} not present in document`,
		};
	const payload = command.payload;
	const track = findTrackById(scene, payload.sourceTrackId);
	const targets = track?.elements.filter(
		(element) => element.id === payload.elementId,
	);
	if (!targets?.length)
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${payload.elementId} not present in the requested track`,
		};
	for (const target of targets) {
		if (
			!["video", "image", "text", "sticker", "gauge", "graphic"].includes(
				String(target.type),
			)
		)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "element does not support effects",
			};
		if (Object.hasOwn(target, "effects") && !Array.isArray(target.effects))
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "effects must be an array",
			};
		const effects = (target.effects ?? []) as unknown[];
		if (
			effects.some((entry) => {
				if (!entry || typeof entry !== "object" || Array.isArray(entry))
					return true;
				const value = entry as Record<string, unknown>;
				return (
					typeof value.id !== "string" ||
					!value.id ||
					typeof value.type !== "string" ||
					!value.type ||
					(value.params !== undefined &&
						(!value.params ||
							typeof value.params !== "object" ||
							Array.isArray(value.params))) ||
					(value.enabled !== undefined && typeof value.enabled !== "boolean")
				);
			})
		)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "invalid existing effect object",
			};
		const entries = effects as Record<string, unknown>[];
		if (
			payload.action === "add" &&
			entries.some((entry) => entry.id === payload.effect.id)
		)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "effect id already exists",
			};
		if (
			(payload.action === "remove" ||
				payload.action === "params" ||
				payload.action === "set-enabled") &&
			!entries.some((entry) => entry.id === payload.effectId)
		)
			return {
				status: "rejected",
				reason: "element-not-found",
				detail: `effect ${payload.effectId} not present on element ${payload.elementId}`,
			};
		if (
			payload.action === "params" &&
			entries.some(
				(entry) =>
					entry.id === payload.effectId &&
					entry.params !== undefined &&
					(typeof entry.params !== "object" ||
						entry.params === null ||
						Array.isArray(entry.params)),
			)
		)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "effect params must be an object",
			};
		if (
			payload.action === "reorder" &&
			entries.some(
				(entry) =>
					typeof entry !== "object" || entry === null || Array.isArray(entry),
			)
		)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "effect must be an object",
			};
		if (payload.action === "reorder" && payload.fromIndex >= entries.length)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "effect source index out of range",
			};
	}
	const draft = structuredClone(scene);
	if (!findTrackById(draft, payload.sourceTrackId))
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: "source track no longer resolves",
		};
	const draftTrack = findTrackById(draft, payload.sourceTrackId) as SceneTrack;
	for (const target of draftTrack.elements) {
		if (target.id !== payload.elementId) continue;
		const entries = (target.effects ?? []) as Record<string, unknown>[];
		switch (payload.action) {
			case "add":
				target.effects = [...entries, structuredClone(payload.effect)];
				break;
			case "remove":
				target.effects = entries.filter(
					(entry) => entry.id !== payload.effectId,
				);
				break;
			case "params":
				target.effects = entries.map((entry) =>
					entry.id === payload.effectId
						? {
								...entry,
								params: {
									...(entry.params as Record<string, unknown>),
									...payload.params,
								},
							}
						: entry,
				);
				break;
			case "set-enabled":
				target.effects = entries.map((entry) =>
					entry.id === payload.effectId
						? { ...entry, enabled: payload.enabled }
						: entry,
				);
				break;
			case "reorder": {
				const [entry] = entries.splice(payload.fromIndex, 1);
				entries.splice(Math.min(payload.toIndex, entries.length), 0, entry);
				target.effects = entries;
				break;
			}
			case "replace-list":
				target.effects = structuredClone(payload.effects);
				break;
		}
	}
	return { status: "applied", sceneId: command.sceneId, scenePayload: draft };
}

/** Static raw-mask reference only; canonical Rust owns sampling and geometry. */
function editMask(
	document: Record<string, unknown>,
	command: Extract<TimelineEditCommand, { kind: "timeline.edit-mask" }>,
): EditOutcome {
	if (!parseTimelineEditCommand(command))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid mask intent",
		};
	const scene = findScenePayload(document, command.sceneId);
	if (!scene)
		return {
			status: "rejected",
			reason: "scene-not-found",
			detail: `scene ${command.sceneId} not present in document`,
		};
	const payload = command.payload;
	const track = findTrackById(scene, payload.sourceTrackId);
	const targets = track?.elements.filter(
		(element) => element.id === payload.elementId,
	);
	if (!targets?.length)
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: "element not present on source track",
		};
	const numericKeys: Record<string, true> = {
		centerX: true,
		centerY: true,
		width: true,
		height: true,
		rotation: true,
		scale: true,
		feather: true,
		strokeWidth: true,
		fontSize: true,
		letterSpacing: true,
		lineHeight: true,
	};
	const boxed: Record<string, true> = {
		rectangle: true,
		ellipse: true,
		heart: true,
		diamond: true,
		star: true,
		"cinematic-bars": true,
	};
	let canonicalRequired =
		payload.action === "insert-point" || payload.action === "append-point";
	for (const target of targets) {
		if (!["video", "image", "graphic", "effect"].includes(String(target.type)))
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "element does not support masks",
			};
		const masks = Object.hasOwn(target, "masks") ? target.masks : [];
		if (
			!Array.isArray(masks) ||
			!parseTimelineEditCommand({
				...command,
				payload: {
					payloadVersion: 1,
					elementId: payload.elementId,
					sourceTrackId: payload.sourceTrackId,
					action: "replace-list",
					masks,
				},
			})
		)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "invalid existing masks",
			};
		if (payload.action === "replace-list") continue;
		const matches = (masks as Record<string, unknown>[]).filter(
			(mask) => mask.id === payload.maskId,
		);
		if (!matches.length)
			return {
				status: "rejected",
				reason: "element-not-found",
				detail: "mask not present on element",
			};
		if (payload.action === "params") {
			if (
				target.animations !== undefined &&
				(target.animations === null ||
					typeof target.animations !== "object" ||
					Array.isArray(target.animations))
			)
				return {
					status: "rejected",
					reason: "payload-invalid",
					detail: "animations must be an object",
				};
			const animations = (target.animations ?? {}) as Record<string, unknown>;
			for (const mask of matches) {
				const kind = String(mask.type);
				for (const key of Object.keys(payload.params)) {
					const builtinNumeric =
						Object.hasOwn(numericKeys, key) &&
						(Object.hasOwn(boxed, kind) ||
							["split", "text", "freeform"].includes(kind)) &&
						(!["width", "height"].includes(key) ||
							Object.hasOwn(boxed, kind)) &&
						(!["fontSize", "letterSpacing", "lineHeight"].includes(key) ||
							kind === "text") &&
						!(key === "scale" && kind === "split");
					const channel = animations[`masks.${payload.maskId}.params.${key}`];
					if (
						builtinNumeric &&
						channel !== null &&
						typeof channel === "object" &&
						!Array.isArray(channel) &&
						"keys" in channel &&
						Array.isArray(channel.keys) &&
						channel.keys.length > 0
					) {
						if (typeof payload.params[key] !== "number")
							return {
								status: "rejected",
								reason: "payload-invalid",
								detail:
									"animated builtin mask params require finite numeric values",
							};
						canonicalRequired = true;
					}
				}
			}
		}
		if (payload.action === "delete-points") {
			for (const mask of matches) {
				const params = mask.params;
				if (
					mask.type !== "freeform" ||
					params === null ||
					typeof params !== "object" ||
					!("path" in params) ||
					!Array.isArray(params.path)
				)
					return {
						status: "rejected",
						reason: "payload-invalid",
						detail: "point deletion requires a freeform path array",
					};
			}
		}
	}
	if (canonicalRequired)
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail: "mask animation and geometry edits require canonical Rust",
		};
	const draft = structuredClone(scene);
	const draftMaskTrack = findTrackById(draft, payload.sourceTrackId);
	if (!draftMaskTrack)
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: "source track no longer resolves",
		};
	for (const target of draftMaskTrack.elements) {
		if (target.id !== payload.elementId) continue;
		const masks = (target.masks ?? []) as Record<string, unknown>[];
		if (payload.action === "replace-list") {
			target.masks = structuredClone(payload.masks);
			continue;
		}
		if (payload.action === "remove") {
			target.masks = masks.filter((mask) => mask.id !== payload.maskId);
			if (
				target.animations !== null &&
				typeof target.animations === "object" &&
				!Array.isArray(target.animations)
			) {
				const animations = target.animations as Record<string, unknown>;
				for (const path of Object.keys(animations)) {
					const parsed = /^masks\.([^.]+)\.params\.([^.]+)$/.exec(path);
					if (
						parsed &&
						parsed[1] === payload.maskId &&
						Object.hasOwn(numericKeys, parsed[2])
					)
						delete animations[path];
				}
				if (Object.keys(animations).length === 0) delete target.animations;
			}
			continue;
		}
		for (const mask of masks) {
			if (mask.id !== payload.maskId) continue;
			const params = mask.params as Record<string, unknown>;
			if (payload.action === "set-inverted") params.inverted = payload.inverted;
			if (payload.action === "params")
				mask.params = { ...params, ...structuredClone(payload.params) };
			if (payload.action === "delete-points") {
				const path = params.path as unknown[];
				const remaining = path.filter(
					(point) =>
						point === null ||
						typeof point !== "object" ||
						!("id" in point) ||
						typeof point.id !== "string" ||
						!payload.pointIds.includes(point.id),
				);
				if (remaining.length !== path.length) {
					params.path = remaining;
					params.closed = params.closed === true && remaining.length >= 3;
				}
			}
		}
	}
	return { status: "applied", sceneId: command.sceneId, scenePayload: draft };
}

type ScopedKind =
	| "timeline.set-effect"
	| "timeline.remove-effect"
	| "timeline.set-mask"
	| "timeline.remove-mask";

function scopedTarget(kind: ScopedKind): { list: "effects" | "masks" } {
	return kind.endsWith("effect") ? { list: "effects" } : { list: "masks" };
}

/** Set-effect / set-mask: replace-or-append by id on the element. */
function elementScopedSet(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: ScopedKind },
): EditOutcome {
	const payload = command.payload as unknown as {
		elementId: string;
		effect?: Record<string, unknown>;
		mask?: Record<string, unknown>;
	};
	const isEffect = command.kind === "timeline.set-effect";
	const body = isEffect ? payload.effect : payload.mask;
	if (!body) {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: `${isEffect ? "effect" : "mask"} missing`,
		};
	}
	const groups = decodeScene(document, command.sceneId);
	if (!groups.decoded) return groups.rejection;
	const { scene, draft } = groups;
	if (!findElement(scene, payload.elementId)) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${payload.elementId} not present`,
		};
	}
	const { list } = scopedTarget(command.kind);
	const target = findElement(draft, payload.elementId) as Record<
		string,
		unknown
	>;
	target[list] ??= [];
	const entries = target[list] as Array<Record<string, unknown>>;
	const rest = entries.filter((entry) => entry.id !== body.id);
	rest.push(body);
	target[list] = rest;
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: draft,
	};
}

/** Remove-effect / remove-mask: drop by id. */
function elementScopedRemove(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: ScopedKind },
): EditOutcome {
	const payload = command.payload as unknown as {
		elementId: string;
		effectId?: string;
		maskId?: string;
	};
	const isEffect = command.kind === "timeline.remove-effect";
	const targetId = isEffect ? payload.effectId : payload.maskId;
	if (!targetId) {
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: `${isEffect ? "effectId" : "maskId"} missing`,
		};
	}
	const groups = decodeScene(document, command.sceneId);
	if (!groups.decoded) return groups.rejection;
	const { scene, draft } = groups;
	if (!findElement(scene, payload.elementId)) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${payload.elementId} not present`,
		};
	}
	const { list } = scopedTarget(command.kind);
	const target = findElement(draft, payload.elementId) as Record<
		string,
		unknown
	>;
	const entries = (target[list] as Array<Record<string, unknown>>) ?? [];
	const rest = entries.filter((entry) => entry.id !== targetId);
	if (rest.length === entries.length) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `${isEffect ? "effect" : "mask"} ${targetId} not present on element ${payload.elementId}`,
		};
	}
	target[list] = rest;
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: draft,
	};
}

/** Set-animation slice (v1.2): replace the channel's keyframes array
 * (opaque UI passthrough). */
function setAnimation(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.set-animation" },
): EditOutcome {
	const payload = command.payload;
	const groups = decodeScene(document, command.sceneId);
	if (!groups.decoded) return groups.rejection;
	const { scene, draft } = groups;
	if (!findElement(scene, payload.elementId)) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${payload.elementId} not present`,
		};
	}
	const target = findElement(draft, payload.elementId) as Record<
		string,
		unknown
	>;
	target.animations ??= {};
	const animations = target.animations as Record<string, unknown>;
	animations[payload.propertyPath] = [...payload.keyframes];
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: draft,
	};
}

/** Remove-animation slice (v1.2): delete the channel. */
function removeAnimation(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.remove-animation" },
): EditOutcome {
	const payload = command.payload;
	const groups = decodeScene(document, command.sceneId);
	if (!groups.decoded) return groups.rejection;
	const { scene, draft } = groups;
	if (!findElement(scene, payload.elementId)) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${payload.elementId} not present`,
		};
	}
	const target = findElement(draft, payload.elementId) as {
		animations?: Record<string, unknown>;
	};
	if (!(payload.propertyPath in (target.animations ?? {}))) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `animation channel ${payload.propertyPath} not present on element ${payload.elementId}`,
		};
	}
	delete target.animations?.[payload.propertyPath];
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: draft,
	};
}

/** Set-params slice (v1.2): merge patch into the element params map;
 * null deletes the key. */
function setParams(
	document: Record<string, unknown>,
	command: TimelineEditCommand & { kind: "timeline.set-params" },
): EditOutcome {
	const payload = command.payload;
	if (payload.mode !== undefined || payload.sourceTrackId !== undefined)
		return {
			status: "rejected",
			reason: "kind-unsupported",
			detail:
				"Explicit parameter replacement requires the canonical Rust timeline executor",
		};
	const groups = decodeScene(document, command.sceneId);
	if (!groups.decoded) return groups.rejection;
	const { scene, draft } = groups;
	if (!findElement(scene, payload.elementId)) {
		return {
			status: "rejected",
			reason: "element-not-found",
			detail: `element ${payload.elementId} not present`,
		};
	}
	const target = findElement(draft, payload.elementId) as {
		params?: Record<string, unknown>;
	};
	target.params ??= {};
	const params = target.params;
	for (const [key, value] of Object.entries(payload.params)) {
		if (value === null) delete params[key];
		else params[key] = value;
	}
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: draft,
	};
}

function executeBatch(
	document: Record<string, unknown>,
	command: Extract<TimelineEditCommand, { kind: "timeline.batch" }>,
	mapSourceSpan?: (
		element: Readonly<Record<string, unknown>>,
		clipTicks: number,
	) => number,
): EditOutcome {
	const originalDocument = structuredClone(document) as Record<string, unknown>;
	const draft = structuredClone(document) as Record<string, unknown>;
	if (!parseTimelineEditCommand(command))
		return {
			status: "rejected",
			reason: "payload-invalid",
			detail: "invalid batch payload",
		};
	const originalScene = findScenePayload(originalDocument, command.sceneId);
	if (!originalScene)
		return {
			status: "rejected",
			reason: "scene-not-found",
			detail: "batch scene missing",
		};
	const movedIds = new Set<string>();
	for (const operation of command.payload.operations) {
		if (operation.kind !== "timeline.move") continue;
		const { elementId, sourceTrackId } = operation.payload;
		if (typeof elementId !== "string" || movedIds.has(elementId))
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "duplicate or invalid move element",
			};
		movedIds.add(elementId);
		if (
			sourceTrackId !== undefined &&
			findTrackWithElement(originalScene, elementId)?.id !== sourceTrackId
		)
			return {
				status: "rejected",
				reason: "element-not-found",
				detail: "source track does not contain element",
			};
	}
	const closeRippleOperations = command.payload.operations.flatMap(
		(operation) =>
			["timeline.trim", "timeline.move"].includes(operation.kind) &&
			operation.payload.ripplePolicy === "close" &&
			typeof operation.payload.elementId === "string"
				? [{ elementId: operation.payload.elementId }]
				: [],
	);
	for (const [index, operation] of command.payload.operations.entries()) {
		const nestedPayload = { ...operation.payload };
		if (operation.kind === "timeline.move") delete nestedPayload.sourceTrackId;
		if (
			["timeline.trim", "timeline.move"].includes(operation.kind) &&
			(command.payload.ripplePolicy !== undefined ||
				nestedPayload.ripplePolicy === "close")
		)
			nestedPayload.ripplePolicy = "leave";
		if (
			operation.kind === "timeline.ripple-delete" &&
			command.payload.ripplePolicy !== undefined
		)
			nestedPayload.gapPolicy = "leave";
		const nestedInput: Record<string, unknown> = {
			kind: operation.kind,
			commandId: `${command.commandId}:operation:${index}`,
			expectedRevision: command.expectedRevision,
			sceneId: command.sceneId,
			payload: nestedPayload,
		};
		const nested = parseTimelineEditCommand(nestedInput);
		if (!nested)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: `batch operation ${index} failed validation`,
			};
		const outcome = trimScenePayload(draft, nested, mapSourceSpan);
		if (outcome.status === "rejected") return outcome;
		const scenes = draft.scenes;
		if (!Array.isArray(scenes))
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "document scenes missing",
			};
		const entry = scenes.find(
			(scene) =>
				typeof scene === "object" &&
				scene !== null &&
				(scene as { sceneId?: unknown }).sceneId === outcome.sceneId,
		) as Record<string, unknown> | undefined;
		if (!entry)
			return {
				status: "rejected",
				reason: "scene-not-found",
				detail: `scene ${outcome.sceneId} not present`,
			};
		const payload = entry.payload;
		if (
			typeof payload !== "object" ||
			payload === null ||
			Array.isArray(payload)
		)
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "scene payload invalid",
			};
		if ("scenePayload" in payload)
			(payload as Record<string, unknown>).scenePayload = outcome.scenePayload;
		else entry.payload = outcome.scenePayload;
	}
	if (
		command.payload.ripplePolicy !== "leave" &&
		(command.payload.ripplePolicy === "close" ||
			closeRippleOperations.length > 0)
	) {
		const final = findScenePayload(draft, command.sceneId);
		if (!final || !validRippleScene(originalScene) || !validRippleScene(final))
			return {
				status: "rejected",
				reason: "payload-invalid",
				detail: "invalid batch ripple interval",
			};
		applyBatchTrimRipples(
			originalDocument,
			draft,
			command.sceneId,
			closeRippleOperations,
			command.payload.ripplePolicy === "close",
		);
	}
	const finalScene = findScenePayload(draft, command.sceneId);
	if (!finalScene)
		return {
			status: "rejected",
			reason: "scene-not-found",
			detail: `scene ${command.sceneId} not present`,
		};
	if (command.payload.pruneEmptyTracks === true) {
		const tracks = finalScene.tracks as Record<string, unknown>;
		for (const key of ["overlay", "audio"]) {
			const group = tracks[key];
			if (Array.isArray(group))
				tracks[key] = group.filter(
					(track) =>
						!Array.isArray(track?.elements) || track.elements.length > 0,
				);
		}
	}
	return {
		status: "applied",
		sceneId: command.sceneId,
		scenePayload: finalScene,
	};
}

function applyTrimRipple(
	scene: Record<string, unknown>,
	elementId: string,
	originalEnd: number,
	freedDuration: number,
	sourceTrackId?: string,
): void {
	if (freedDuration <= 0) return;
	const tracks = scene.tracks;
	if (typeof tracks !== "object" || tracks === null) return;
	const trackObject = tracks as Record<string, unknown>;
	const groups = [
		trackObject.main,
		...(Array.isArray(trackObject.overlay) ? trackObject.overlay : []),
		...(Array.isArray(trackObject.audio) ? trackObject.audio : []),
	];
	for (const group of groups) {
		if (typeof group !== "object" || group === null) continue;
		if (
			sourceTrackId !== undefined &&
			(group as Record<string, unknown>).id !== sourceTrackId
		)
			continue;
		const elements = (group as Record<string, unknown>).elements;
		if (
			!Array.isArray(elements) ||
			!elements.some(
				(entry) =>
					typeof entry === "object" &&
					entry !== null &&
					(entry as Record<string, unknown>).id === elementId,
			)
		)
			continue;
		for (const entry of elements) {
			if (typeof entry !== "object" || entry === null) continue;
			const value = entry as Record<string, unknown>;
			if (
				value.id !== elementId &&
				typeof value.startTime === "number" &&
				value.startTime >= originalEnd
			)
				value.startTime -= freedDuration;
		}
		return;
	}
}

function applyBatchTrimRipples(
	originalDocument: Record<string, unknown>,
	draft: Record<string, unknown>,
	sceneId: string,
	operations: readonly { elementId: string }[],
	wholeScene = false,
): void {
	if (!wholeScene && operations.length === 0) return;
	const originalScene = findScenePayload(originalDocument, sceneId);
	const finalScene = findScenePayload(draft, sceneId);
	if (!originalScene || !finalScene) return;
	const selectedIds = new Set(
		operations.map((operation) => operation.elementId),
	);
	const finalIds = new Set(
		trackGroups(finalScene).flatMap((track) =>
			track.elements.map((entry) => entry.id),
		),
	);
	for (const originalTrack of trackGroups(originalScene)) {
		const finalTrack = findTrackById(finalScene, originalTrack.id);
		if (!finalTrack) continue;
		const oldIds = new Set(originalTrack.elements.map((entry) => entry.id));
		const vacated: Array<{ start: number; end: number }> = [];
		for (const element of originalTrack.elements) {
			if (!wholeScene && !selectedIds.has(String(element.id))) continue;
			const oldSpan = rippleSpan(element);
			if (!oldSpan) continue;
			const after = finalTrack.elements.find(
				(entry) => entry.id === element.id,
			);
			const newSpan = after ? rippleSpan(after) : undefined;
			if (newSpan && oldSpan.end > newSpan.end)
				vacated.push({ start: newSpan.end, end: oldSpan.end });
			else if (!finalIds.has(element.id)) vacated.push(oldSpan);
		}
		const joined = finalTrack.elements.flatMap((element) => {
			const span = !oldIds.has(element.id) ? rippleSpan(element) : undefined;
			return span ? [span] : [];
		});
		let freed = mergeRippleSpans(vacated);
		for (const occupied of mergeRippleSpans(joined)) {
			freed = freed.flatMap((span) => {
				if (occupied.end <= span.start || occupied.start >= span.end)
					return [span];
				const pieces = [];
				if (occupied.start > span.start)
					pieces.push({ start: span.start, end: occupied.start });
				if (occupied.end < span.end)
					pieces.push({ start: occupied.end, end: span.end });
				return pieces;
			});
		}
		for (const gap of freed.sort((first, second) => second.end - first.end)) {
			for (const element of finalTrack.elements) {
				if (
					typeof element.startTime === "number" &&
					element.startTime >= gap.end
				)
					element.startTime -= gap.end - gap.start;
			}
		}
	}
}

function rippleSpan(
	element: Record<string, unknown>,
): { start: number; end: number } | undefined {
	const { startTime, duration } = element;
	if (
		typeof startTime !== "number" ||
		typeof duration !== "number" ||
		duration <= 0
	)
		return undefined;
	return { start: startTime, end: startTime + duration };
}

function mergeRippleSpans(
	spans: Array<{ start: number; end: number }>,
): Array<{ start: number; end: number }> {
	const merged: Array<{ start: number; end: number }> = [];
	for (const span of spans.sort(
		(first, second) => first.start - second.start,
	)) {
		const previous = merged.at(-1);
		if (previous && span.start <= previous.end)
			previous.end = Math.max(previous.end, span.end);
		else merged.push({ ...span });
	}
	return merged;
}

type SceneTrack = {
	readonly id: string;
	readonly type?: unknown;
	elements: Record<string, unknown>[];
	[key: string]: unknown;
};

function findTrackWithElement(
	scene: Record<string, unknown>,
	elementId: string,
): SceneTrack | undefined {
	for (const track of trackGroups(scene)) {
		if (track.elements.some((entry) => entry.id === elementId)) return track;
	}
	return undefined;
}

function findTrackById(
	scene: Record<string, unknown>,
	trackId: string,
): SceneTrack | undefined {
	return trackGroups(scene).find((track) => track.id === trackId);
}

function rawTrackById(
	scene: Record<string, unknown>,
	trackId: string,
): Record<string, unknown> | undefined {
	const tracks = scene.tracks;
	if (typeof tracks !== "object" || tracks === null) return undefined;
	const containers = tracks as Record<string, unknown>;
	const candidates = [
		containers.main,
		...(Array.isArray(containers.overlay) ? containers.overlay : []),
		...(Array.isArray(containers.audio) ? containers.audio : []),
	];
	return candidates.find(
		(candidate): candidate is Record<string, unknown> =>
			typeof candidate === "object" &&
			candidate !== null &&
			!Array.isArray(candidate) &&
			candidate.id === trackId &&
			Array.isArray(candidate.elements),
	);
}

function trackGroups(scene: Record<string, unknown>): SceneTrack[] {
	const tracks = scene.tracks;
	if (typeof tracks !== "object" || tracks === null) return [];
	const value = tracks as Record<string, unknown>;
	const candidates = [
		value.main,
		...(Array.isArray(value.overlay) ? value.overlay : []),
		...(Array.isArray(value.audio) ? value.audio : []),
	];
	return candidates.flatMap((candidate) => {
		if (typeof candidate !== "object" || candidate === null) return [];
		const record = candidate as Record<string, unknown>;
		if (typeof record.id !== "string" || !Array.isArray(record.elements))
			return [];
		const elements = record.elements.filter(
			(entry): entry is Record<string, unknown> =>
				typeof entry === "object" && entry !== null && !Array.isArray(entry),
		);
		return [{ ...record, id: record.id, elements }];
	});
}

function findScenePayload(
	document: Record<string, unknown>,
	sceneId: string,
): Record<string, unknown> | undefined {
	const scenes = document.scenes;
	if (!Array.isArray(scenes)) return undefined;
	for (const entry of scenes) {
		if (
			typeof entry === "object" &&
			entry !== null &&
			(entry as { sceneId?: unknown }).sceneId === sceneId
		) {
			const payload = (entry as { payload?: unknown }).payload;
			if (
				typeof payload !== "object" ||
				payload === null ||
				Array.isArray(payload)
			)
				return undefined;
			const scenePayload =
				"scenePayload" in payload ? payload.scenePayload : payload;
			if (
				typeof scenePayload === "object" &&
				scenePayload !== null &&
				!Array.isArray(scenePayload)
			) {
				return scenePayload as Record<string, unknown>;
			}
		}
	}
	return undefined;
}

function findElement(
	scene: Record<string, unknown>,
	elementId: string,
): Record<string, unknown> | undefined {
	const tracks = scene.tracks;
	if (typeof tracks !== "object" || tracks === null) return undefined;
	const { main, overlay, audio } = tracks as {
		main?: { elements?: unknown[] };
		overlay?: Array<{ elements?: unknown[] }>;
		audio?: Array<{ elements?: unknown[] }>;
	};
	const groups: Array<{ elements?: unknown[] }> = [
		...(main ? [main] : []),
		...(overlay ?? []),
		...(audio ?? []),
	];
	for (const group of groups) {
		for (const element of group?.elements ?? []) {
			if (
				typeof element === "object" &&
				element !== null &&
				(element as { id?: unknown }).id === elementId
			) {
				return element as Record<string, unknown>;
			}
		}
	}
	return undefined;
}
