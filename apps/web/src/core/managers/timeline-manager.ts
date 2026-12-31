import { applyElementUpdate } from "@/lib/timeline/update-pipeline";
import { clampSphereCamera, zoomSphereCamera } from "rimecut-wasm";
import { RETIME_SPEED_PATH } from "@/lib/animation/retime-channel";
import type { EditorCore } from "@/core";
import type {
	ProjectDocument,
	TimelineAnimationPrecision,
	TimelineBatchOperation,
	TimelineEditCommand,
	TimelinePastePayload,
	TimelineEditElementAction,
} from "@rimecut/api/headless";
import type {
	AnimationIntent,
	PreviewAnimationIntent,
} from "@/lib/headless/animation-intents";
import { buildAnimationDescriptor } from "@/lib/headless/animation-intents";
import type {
	TimelineEditAnimationPayload,
	TimelineEditRetimePayload,
} from "@rimecut/api/headless";
import { parseTimelineEditCommand } from "@rimecut/api/headless";
import type { ElementBounds } from "@/lib/preview/element-bounds";
import type { EditorSelectionSnapshot } from "@/lib/selection/editor-selection";
import type { SelectedMovementSelection } from "@/lib/selection/editor-selection";
import type { MovementIntent } from "./movement-intent";
import { useMovementStore } from "@/stores/movement-store";
import type { ParamValue, ParamValues } from "@/lib/params";
import type {
	ElementRef,
	SceneTracks,
	TrackType,
	TimelineTrack,
	TimelineElement,
	TScene,
	MaskableElement,
	VisualElement,
	CreateTimelineElement,
} from "@/lib/timeline";
import { calculateTotalDuration } from "@/lib/timeline";
import { TimelineDragSource } from "@/lib/timeline/drag-source";
import { findTrackInSceneTracks } from "@/lib/timeline/track-element-update";
import { buildDefaultEffectInstance } from "@/lib/effects";
import {
	effectListOperations,
	effectTargets,
	isEffectOnlyUpdate,
} from "./effect-intent";
import {
	hasMaskActionTarget,
	isMaskOnlyUpdate,
	maskListOperations,
	maskTargets,
	type MaskCommand,
	type MaskParamPatch,
	type MaskParamsIntent,
} from "./mask-intent";
import type { Mask } from "@/lib/masks/types";
import {
	buildMaskParamPath,
	buildMaskParamUpdates,
} from "@/lib/animation/mask-param-channel";
import {
	getElementKeyframes,
	getKeyframeAtTime,
	getKeyframeById,
	hasKeyframesForPath,
} from "@/lib/animation";
import { resolveMovementParam } from "@/lib/movement/evaluator";
import type { TimelineMaskJson } from "@rimecut/api/headless";
import {
	buildParameterOperations,
	isParameterOnlyUpdate,
	type ParameterElementUpdate,
} from "./parameter-intent";
import { selectionWithoutTrack, trackFromDocument } from "./track-intent";
import {
	documentScene,
	elementInTracks,
	elementStateOperations,
	isElementStateOnlyUpdate,
	muteOperations,
	visibilityOperations,
} from "./element-state-intent";
import type {
	HeadlessProjectAdapter,
	HeadlessTimelineEditBinding,
} from "./headless-project-adapter";
import type { ProjectTransactionOperation } from "@rimecut/api/headless";
import { generateImageThumbnailFromBlob } from "@/lib/media/image-thumbnail";
import { generateUUID } from "@/utils/id";
import type { MediaAsset } from "@/lib/media/types";
import { discardMediaAssetBackgroundTask } from "@/lib/media/background-processing";
import { captureFreezeFrame } from "@/lib/media/capture-freeze-frame";
import { resolveTransitionsAtTime } from "@/lib/transitions/resolve";
import {
	lastFrameMediaTime,
	formatTimecodeSafe,
	type MediaTime,
	ZERO_MEDIA_TIME,
	roundMediaTime,
	mediaTimeFromSeconds,
	roundFrameTime,
} from "@/lib/wasm";
import type {
	AnimationPath,
	AnimationInterpolation,
	ScalarCurveKeyframePatch,
} from "@/lib/animation/types";
import { getElementLocalTime } from "@/lib/animation";
import type {
	PlannedElementMove,
	PlannedTrackCreation,
} from "@/lib/timeline/group-move";
import { DEFAULT_TRACK_NAMES } from "@/lib/timeline/tracks";

import { removeElementTrackingHistory } from "@/lib/tracking/tracking-history";
import { useTrackingStore } from "@/lib/tracking/tracking-store";
import { buildInsertIntent, type InsertElementParams } from "./insert-intent";
import { transitionsRegistry } from "@/lib/transitions";
import { buildDefaultParamValues } from "@/lib/registry";
import {
	documentHasTransition,
	isTransitionTypeUnchanged,
	type TransitionCommand,
	type TransitionTarget,
	type TransitionParams,
	type TransitionEditResult,
} from "./transition-intent";
import type { ElementClipboardItem } from "@/lib/clipboard/types";
export function resolveElementsWithTracks({
	tracks,
	elements,
}: {
	tracks: SceneTracks;
	elements: { trackId: string; elementId: string }[];
}): Array<{ track: TimelineTrack; element: TimelineElement }> {
	const allTracks = [...tracks.overlay, tracks.main, ...tracks.audio];
	return elements.flatMap(({ trackId, elementId }) => {
		const selectedTrack = allTracks.find((track) => track.id === trackId);
		const selectedElement = selectedTrack?.elements.find(
			(element) => element.id === elementId,
		);
		if (selectedTrack && selectedElement) {
			return [{ track: selectedTrack, element: selectedElement }];
		}

		const matches = allTracks.flatMap((track) => {
			const element = track.elements.find(
				(candidate) => candidate.id === elementId,
			);
			return element ? [{ track, element }] : [];
		});
		return matches.length === 1 ? matches : [];
	});
}
export type PanoramaPreviewOverride = Partial<
	Record<"pan" | "tilt" | "roll" | "fov" | "distortion", number>
>;

export type PanoramaRotationAxis = "pan" | "tilt" | "roll";
export type PanoramaRotationValues = Record<PanoramaRotationAxis, number>;

export interface CommitPanoramaViewParams {
	trackId: string;
	elementId: string;
	localTime: MediaTime | number;
	values: PanoramaRotationValues;
}

export type CommitPanoramaViewResult =
	| {
			status: "committed";
			changedAxes: PanoramaRotationAxis[];
			keyframedAxes: PanoramaRotationAxis[];
			staticAxes: PanoramaRotationAxis[];
	  }
	| { status: "noop"; reason: "no-change" }
	| {
			status: "blocked";
			reason:
				| "movement"
				| "invalid-target"
				| "invalid-time"
				| "invalid-values"
				| "execution-error";
			message?: string;
	  };

type PanoramaCommitEvaluation =
	| {
			ready: true;
			command: TimelineEditCommand;
			changedAxes: PanoramaRotationAxis[];
			keyframedAxes: PanoramaRotationAxis[];
			staticAxes: PanoramaRotationAxis[];
	  }
	| { ready: false; result: CommitPanoramaViewResult };

const PANORAMA_ROTATION_AXES: readonly PanoramaRotationAxis[] = [
	"pan",
	"tilt",
	"roll",
];
/** Playhead drift tolerated between gesture capture and queued dispatch. */
const PANORAMA_COMMIT_TIME_TOLERANCE = 2;
/** A pose difference below this is numerical noise, not an edit. */
const PANORAMA_AXIS_EPSILON = 1e-5;
type TimelinePasteCommand = Extract<
	TimelineEditCommand,
	{ kind: "timeline.paste" }
>;
type TimelinePasteGroup = {
	sourceTrackId: string;
	newTrackId: string;
	trackType: TrackType;
	elements: { newElementId: string; elementData: Record<string, unknown> }[];
};

type PreviewElementPatch = {
	elementId: string;
	trackId?: string;
	patch: Partial<TimelineElement>;
	gestureToken?: string;
};

type TrackCommandSelection = {
	expectedSelection: EditorSelectionSnapshot;
	previousSelection: EditorSelectionSnapshot;
	resolve: (document: ProjectDocument) => void;
	apply: () => void;
};

const skippedMaskMutation = Symbol("skipped-mask-mutation");
const supportedPreviewFields: ReadonlySet<string> = new Set([
	"params",
	"effects",
	"masks",
	"hidden",
	"isSourceAudioEnabled",
]);

export class TimelineManager {
	/** Timeline mutation previews stay local; settled edits use Session authority. */
	private freezeFrameBusy = false;
	private listeners = new Set<() => void>();
	private parameterCommitQueue: Promise<void> = Promise.resolve();
	private trackMutationQueue: Promise<void> = Promise.resolve();
	private previewOverlay = new Map<string, Partial<TimelineElement>>();
	private effectPreviewOverlay = new Map<string, ParameterElementUpdate>();
	private effectPreviewOrigins = new WeakMap<
		object,
		{ adapter: HeadlessProjectAdapter | null; sceneId: string | undefined }
	>();
	private maskPreviewIntents = new WeakMap<object, MaskParamsIntent[]>();
	private animationPreviewIntents = new Map<
		string,
		{
			adapter: HeadlessProjectAdapter | null;
			sceneId: string | undefined;
			token: string;
			selectionBefore: EditorSelectionSnapshot;
			intents: AnimationIntent[];
		}
	>();
	private animationPreviewOverlay = new Map<string, PreviewElementPatch>();
	private animationPreviewBases = new Map<string, ParamValues>();
	private animationPreviewOrigins = new WeakMap<
		object,
		{ adapter: HeadlessProjectAdapter | null; sceneId: string | undefined }
	>();
	private panoramaPreviewOverrides = new Map<string, PanoramaPreviewOverride>();
	private panoramaZoomAnchors = new Map<
		string,
		{
			anchor: [number, number];
			capturedTime: number;
			projectId: string;
			aspect: number;
		}
	>();

	resetPanoramaZoomCurve({ elementId }: { elementId: string }): void {
		this.panoramaZoomAnchors.delete(elementId);
	}

	zoomPanoramaCamera({
		elementId,
		fov,
		distortion,
		delta,
		capturedTime,
	}: {
		elementId: string;
		fov: number;
		distortion: number;
		delta: number;
		capturedTime: number;
	}): { fov: number; distortion: number } {
		const project = this.editor.project.getActive();
		const projectId = project.metadata.id;
		const aspect =
			project.settings.canvasSize.width / project.settings.canvasSize.height;
		const [clampedFov, clampedDistortion] = clampSphereCamera(fov, distortion);
		const cached = this.panoramaZoomAnchors.get(elementId);
		const anchor =
			cached?.projectId === projectId &&
			cached.capturedTime === capturedTime &&
			cached.aspect === aspect
				? cached.anchor
				: undefined;
		const next = zoomSphereCamera(
			clampedFov,
			clampedDistortion,
			aspect,
			delta,
			anchor?.[0],
			anchor?.[1],
		);
		this.panoramaZoomAnchors.set(elementId, {
			anchor: [next[2], next[3]],
			capturedTime,
			projectId,
			aspect,
		});
		return { fov: next[0], distortion: next[1] };
	}
	private committingPanoramaElements = new Set<string>();
	private previewTracksSnapshot: {
		tracks: SceneTracks;
		version: number;
		value: SceneTracks;
	} | null = null;
	private committingElementPatches: PreviewElementPatch[] = [];
	private committingTextOverrides: { elementId: string; content: string }[] =
		[];
	private pendingPreviewCommits = new Map<
		symbol,
		{
			elementPatches: PreviewElementPatch[];
			textOverrides: { elementId: string; content: string }[];
		}
	>();
	private _version = 0;
	private panoramaPreviewVersion = 0;
	public readonly dragSource = new TimelineDragSource();

	constructor(private editor: EditorCore) {}
	async addTrack({
		type,
		index,
	}: {
		type: TrackType;
		index?: number;
	}): Promise<string> {
		const trackId = generateUUID();
		await this.runTrackMutation(async (scene, adapter) => {
			await this.commitTrackCommand(scene, adapter, {
				kind: "timeline.add-track",
				commandId: `ui-track-add-${generateUUID()}`,
				sceneId: scene.id,
				expectedRevision: adapter.describeRevision(),
				payload: {
					payloadVersion: 1,
					type,
					trackId,
					placement: "default",
					...(index !== undefined ? { displayIndex: index } : {}),
				},
			});
		});
		return trackId;
	}

	async removeTrack({ trackId }: { trackId: string }): Promise<void> {
		await this.runTrackMutation(async (scene, adapter) => {
			if (
				scene.tracks.main.id === trackId ||
				!findTrackInSceneTracks({ tracks: scene.tracks, trackId })
			)
				return;
			await this.commitTrackCommand(
				scene,
				adapter,
				{
					kind: "timeline.remove-track",
					commandId: `ui-track-remove-${generateUUID()}`,
					sceneId: scene.id,
					expectedRevision: adapter.describeRevision(),
					payload: { payloadVersion: 1, trackId },
				},
				trackId,
			);
		});
	}

	private runTrackMutation<T>(
		operation: (scene: TScene, adapter: HeadlessProjectAdapter) => Promise<T>,
	): Promise<T> {
		const scene = this.editor.scenes.getActiveSceneOrNull();
		const adapter = this.editor.scenes.getHeadlessAdapter();
		const projectId = this.editor.project.getActiveOrNull()?.metadata.id;
		if (!scene || !adapter || !projectId)
			return Promise.reject(
				new Error("Track edits require an active headless session"),
			);
		const run = this.trackMutationQueue.then(async () => {
			const current = this.editor.scenes.getActiveSceneOrNull();
			if (
				this.editor.scenes.getHeadlessAdapter() !== adapter ||
				this.editor.project.getActiveOrNull()?.metadata.id !== projectId ||
				current?.id !== scene.id
			)
				throw new Error(
					"Track edit Session, project, or scene changed before commit",
				);
			return operation(current, adapter);
		});
		this.trackMutationQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private async commitTrackCommand(
		scene: TScene,
		adapter: HeadlessProjectAdapter,
		command: TimelineEditCommand,
		removedTrackId?: string,
		prepare?: HeadlessTimelineEditBinding["prepare"],
		selection?: TrackCommandSelection,
	): Promise<void> {
		const projectId = this.editor.project.getActiveOrNull()?.metadata.id;
		const previousSelection =
			selection?.previousSelection ?? this.editor.selection.getSnapshot();
		const sameSession = () =>
			this.editor.scenes.getHeadlessAdapter() === adapter &&
			this.editor.project.getActiveOrNull()?.metadata.id === projectId;
		const current = () =>
			sameSession() &&
			this.editor.scenes.getActiveSceneOrNull()?.id === scene.id;
		const result = await adapter.executeTimelineEdit(command, {
			isCurrent: current,
			...(prepare ? { prepare } : {}),
		});
		if (
			result.status === "failed" &&
			command.kind === "timeline.toggle-source-audio" &&
			result.error.detail?.reason === "payload-invalid" &&
			result.error.message === "source media audio is unavailable"
		)
			return;
		if (result.status === "unchanged") return;
		if (result.status !== "applied")
			throw new Error(
				`${command.kind} rejected: ${result.error.code} ${result.error.message}`,
			);
		if (!sameSession()) return;
		if (!current()) {
			selection?.resolve(result.document);
			if (command.recordHistory === false) this.editor.command.clearRedo();
			else
				this.editor.command.pushProtocolEdit(undefined, {
					adapter,
					projectId: result.document.projectId,
					sceneId: scene.id,
					undoToken: result.undoToken,
					previousSelection,
				});
			return;
		}
		this.discardPreview();
		if (removedTrackId) {
			const previousSelection = this.editor.selection.getSnapshot();
			this.editor.selection.restoreSnapshot({
				snapshot: selectionWithoutTrack(previousSelection, removedTrackId),
			});
			if (command.recordHistory === false) this.editor.command.clearRedo();
			else
				this.editor.command.pushProtocolEdit({
					previousSelection,
					selectionOverride: this.editor.selection.getSnapshot(),
				});
		} else if (selection) {
			selection.resolve(result.document);
			this.recordContributionHistory(command, selection);
		} else if (command.recordHistory === false) this.editor.command.clearRedo();
		else this.editor.command.pushProtocolEdit();
		this.notify();
	}

	private runEffectMutation<T>(
		unavailable: T,
		operation: (scene: TScene, adapter: HeadlessProjectAdapter) => Promise<T>,
	): Promise<T> {
		const origin = this.editor.scenes.getActiveSceneOrNull();
		const adapter = this.editor.scenes.getHeadlessAdapter();
		const projectId = this.editor.project.getActiveOrNull()?.metadata.id;
		if (!origin || !adapter || !projectId) return Promise.resolve(unavailable);
		const run = this.trackMutationQueue.then(() => {
			const scene = this.editor.scenes.getActiveSceneOrNull();
			if (
				this.editor.scenes.getHeadlessAdapter() !== adapter ||
				this.editor.project.getActiveOrNull()?.metadata.id !== projectId ||
				scene?.id !== origin.id
			)
				return unavailable;
			return operation(scene, adapter);
		});
		this.trackMutationQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/** Contributions preserve selection unless the action intentionally selects points. */
	private async commitContributionCommand(
		scene: TScene,
		adapter: HeadlessProjectAdapter,
		command: TimelineEditCommand,
		prepare?: HeadlessTimelineEditBinding["prepare"],
		select?: {
			apply: () => void;
			expectedSelection: EditorSelectionSnapshot;
			previousSelection?: EditorSelectionSnapshot;
		},
	): Promise<boolean> {
		const projectId = this.editor.project.getActiveOrNull()?.metadata.id;
		const current = () =>
			this.editor.scenes.getHeadlessAdapter() === adapter &&
			this.editor.project.getActiveOrNull()?.metadata.id === projectId &&
			this.editor.scenes.getActiveSceneOrNull()?.id === scene.id;
		const result = await adapter
			.executeTimelineEdit(command, {
				isCurrent: current,
				...(prepare ? { prepare } : {}),
			})
			.catch((error: unknown) => {
				if (error === skippedMaskMutation) return undefined;
				throw error;
			});
		if (!result || !current()) return false;
		if (result.status === "unchanged") return true;
		if (result.status !== "applied") {
			if (
				result.error.code === "project-command-rejected" &&
				result.error.detail?.reason === "element-not-found"
			)
				return false;
			throw new Error(
				`${command.kind} rejected: ${result.error.code} ${result.error.message}`,
			);
		}
		if (!current()) return false;
		this.recordContributionHistory(command, select);
		this.notify();
		return true;
	}

	private recordContributionHistory(
		command: TimelineEditCommand,
		select?: {
			apply: () => void;
			expectedSelection: EditorSelectionSnapshot;
			previousSelection?: EditorSelectionSnapshot;
		},
	): void {
		const completionSelection = select
			? this.editor.selection.getSnapshot()
			: undefined;
		if (
			select &&
			completionSelection &&
			JSON.stringify(completionSelection) ===
				JSON.stringify(select.expectedSelection)
		) {
			select.apply();
			if (command.recordHistory === false) this.editor.command.clearRedo();
			else
				this.editor.command.pushProtocolEdit({
					previousSelection: select.previousSelection ?? completionSelection,
					selectionOverride: this.editor.selection.getSnapshot(),
				});
		} else if (command.recordHistory === false) this.editor.command.clearRedo();
		else this.editor.command.pushProtocolEdit();
	}

	async applyTransition(input: {
		transitionType: string;
		duration: number;
		selection: { trackId: string; elementId: string }[];
		playheadTime: number;
		existingPolicy: "change-type" | "reject-different";
	}): Promise<TransitionEditResult> {
		return this.commitTransition({
			payloadVersion: 1,
			action: "apply",
			transitionId: generateUUID(),
			type: input.transitionType,
			params: buildDefaultParamValues(
				transitionsRegistry.get(input.transitionType).params,
			),
			duration: input.duration,
			selection: input.selection,
			playheadTime: input.playheadTime,
			existingPolicy: input.existingPolicy,
		});
	}

	async addTransition(input: {
		sourceTrackId: string;
		elementAId: string;
		elementBId: string;
		transitionType: string;
		duration: number;
	}): Promise<TransitionEditResult> {
		return this.commitTransition({
			payloadVersion: 1,
			action: "add",
			sourceTrackId: input.sourceTrackId,
			elementAId: input.elementAId,
			elementBId: input.elementBId,
			transitionId: generateUUID(),
			type: input.transitionType,
			params: buildDefaultParamValues(
				transitionsRegistry.get(input.transitionType).params,
			),
			duration: input.duration,
		});
	}

	async changeTransitionType(input: {
		target: TransitionTarget;
		newType: string;
	}): Promise<TransitionEditResult> {
		return this.commitTransition({
			payloadVersion: 1,
			action: "change-type",
			target: input.target,
			type: input.newType,
			params: buildDefaultParamValues(
				transitionsRegistry.get(input.newType).params,
			),
		});
	}

	async setTransitionDuration(input: {
		target: TransitionTarget;
		duration: number;
		policy: "direct" | "properties" | "drag";
	}): Promise<TransitionEditResult> {
		return this.commitTransition({
			payloadVersion: 1,
			action: "set-duration",
			...input,
		});
	}

	async updateTransitionParams(input: {
		target: TransitionTarget;
		params: TransitionParams;
	}): Promise<TransitionEditResult> {
		return this.commitTransition({
			payloadVersion: 1,
			action: "set-params",
			...input,
		});
	}

	async removeTransition(input: {
		target: TransitionTarget;
	}): Promise<TransitionEditResult> {
		return this.commitTransition({
			payloadVersion: 1,
			action: "remove",
			...input,
		});
	}

	private async commitTransition(
		payload: TransitionCommand["payload"],
	): Promise<TransitionEditResult> {
		if (
			!this.editor.scenes.getActiveSceneOrNull() ||
			!this.editor.scenes.getHeadlessAdapter()
		)
			throw new Error("Headless Session unavailable for transition edit");
		const requested = structuredClone(payload);
		const expectedSelection = structuredClone(
			this.editor.selection.getSnapshot(),
		);
		return this.runTrackMutation(async (scene, adapter) => {
			const projectId = this.editor.project.getActiveOrNull()?.metadata.id;
			const current = () =>
				this.editor.scenes.getHeadlessAdapter() === adapter &&
				this.editor.project.getActiveOrNull()?.metadata.id === projectId &&
				this.editor.scenes.getActiveSceneOrNull()?.id === scene.id;
			const command: TransitionCommand = {
				kind: "timeline.edit-transition",
				commandId: `ui-transition-${generateUUID()}`,
				sceneId: scene.id,
				expectedRevision: adapter.describeRevision(),
				payload: requested,
			};
			let selectedExisted = false;
			const selected = expectedSelection.selectedTransition;
			const result = await adapter.executeTimelineEdit(command, {
				isCurrent: current,
				prepare: (pending, document) => {
					if (requested.action === "remove" && selected)
						selectedExisted = documentHasTransition(
							document,
							scene.id,
							selected,
						);
					return pending;
				},
			});
			if (isTransitionTypeUnchanged(result)) return { status: "unchanged" };
			if (result.status !== "applied" || !current()) return result;
			const clearSelection =
				requested.action === "remove" &&
				selected &&
				selectedExisted &&
				!documentHasTransition(result.document, scene.id, selected);
			this.recordContributionHistory(
				command,
				clearSelection
					? {
							expectedSelection,
							apply: () =>
								this.editor.selection.restoreSnapshot({
									snapshot: { ...expectedSelection, selectedTransition: null },
								}),
						}
					: undefined,
			);
			this.notify();
			return result;
		});
	}

	private async commitEffectUpdates(
		updates: readonly ParameterElementUpdate[],
		pushHistory: boolean,
	): Promise<void> {
		const requested = structuredClone(updates);
		for (const { trackId, elementId } of requested) {
			this.discardEffectPreview({ trackId, elementId });
		}
		await this.runEffectMutation(undefined, async (scene, adapter) => {
			for (const { trackId, elementId } of requested) {
				this.discardEffectPreview({ trackId, elementId });
			}
			const operations = effectListOperations(scene.tracks, requested);
			if (operations.length === 0) return;
			await this.commitContributionCommand(scene, adapter, {
				kind: "timeline.batch",
				commandId: `ui-effect-list-${generateUUID()}`,
				expectedRevision: adapter.describeRevision(),
				sceneId: scene.id,
				...(pushHistory ? {} : { recordHistory: false }),
				payload: { payloadVersion: 1, operations },
			});
		});
	}

	private async commitMaskUpdates(
		updates: readonly ParameterElementUpdate[],
		pushHistory: boolean,
	): Promise<void> {
		const requested = structuredClone(updates);
		await this.runEffectMutation(undefined, async (scene, adapter) => {
			const operations = maskListOperations(scene.tracks, requested);
			if (operations.length === 0) return;
			await this.commitContributionCommand(scene, adapter, {
				kind: "timeline.batch",
				commandId: `ui-mask-list-${generateUUID()}`,
				expectedRevision: adapter.describeRevision(),
				sceneId: scene.id,
				...(pushHistory ? {} : { recordHistory: false }),
				payload: { payloadVersion: 1, operations },
			});
		});
	}

	private async toggleTrackState(
		trackId: string,
		field: "muted" | "hidden",
	): Promise<void> {
		await this.runTrackMutation(async (scene, adapter) => {
			const track = findTrackInSceneTracks({ tracks: scene.tracks, trackId });
			if (
				!track ||
				(field === "muted"
					? track.type !== "video" && track.type !== "audio"
					: track.type === "audio")
			)
				return;
			const command: TimelineEditCommand = {
				kind: "timeline.set-track-state",
				commandId: `ui-track-state-${generateUUID()}`,
				sceneId: scene.id,
				expectedRevision: adapter.describeRevision(),
				payload: { payloadVersion: 1, trackId, [field]: false },
			};
			await this.commitTrackCommand(
				scene,
				adapter,
				command,
				undefined,
				(pending, document) => {
					const target = trackFromDocument(document, scene.id, trackId);
					const enabled =
						field === "muted"
							? "muted" in target && target.muted
							: "hidden" in target && target.hidden;
					return {
						...pending,
						kind: "timeline.set-track-state",
						payload: { payloadVersion: 1, trackId, [field]: !enabled },
					};
				},
			);
		});
	}

	async insertElement({
		element,
		placement,
	}: InsertElementParams): Promise<string> {
		const scene = this.editor.scenes.getActiveSceneOrNull();
		const adapter = this.editor.scenes.getHeadlessAdapter();
		const projectId = this.editor.project.getActiveOrNull()?.metadata.id;
		if (!scene || !adapter || !projectId)
			throw new Error("timeline.insert requires an active headless session");
		const current = () =>
			this.editor.scenes.getHeadlessAdapter() === adapter &&
			this.editor.project.getActiveOrNull()?.metadata.id === projectId &&
			this.editor.scenes.getActiveSceneOrNull()?.id === scene.id;
		const command = buildInsertIntent(
			{ element, placement },
			this.editor.media.getAssets(),
			scene.id,
			adapter.describeRevision(),
		);
		const previousSelection = this.editor.selection.getSnapshot();
		const result = await adapter.executeTimelineEdit(command, {
			isCurrent: current,
		});
		if (result.status === "unchanged") return "";
		if (!current()) return "";
		if (result.status !== "applied")
			throw new Error(
				`timeline.insert rejected: ${result.error.code} ${result.error.message}`,
			);
		const payload = result.document.scenes.find(
			(entry) => entry.sceneId === scene.id,
		)?.payload;
		const resolved =
			payload && typeof payload === "object" && "scenePayload" in payload
				? payload.scenePayload
				: payload;
		const tracks =
			resolved && typeof resolved === "object" && "tracks" in resolved
				? (resolved.tracks as SceneTracks)
				: undefined;
		const track =
			tracks &&
			[...tracks.overlay, tracks.main, ...tracks.audio].find((track) =>
				track.elements.some(
					(element) => element.id === command.payload.element.id,
				),
			);
		if (track)
			this.editor.selection.setSelectedElements({
				elements: [
					{ trackId: track.id, elementId: command.payload.element.id },
				],
			});
		this.editor.command.pushProtocolEdit({
			previousSelection,
			selectionOverride: this.editor.selection.getSnapshot(),
		});
		this.notify();
		return command.payload.element.id;
	}
	async insertElementsOnNewTrack({
		type,
		index,
		elements,
	}: {
		type: TrackType;
		index?: number;
		elements: readonly CreateTimelineElement[];
	}): Promise<string | null> {
		if (elements.length === 0) return null;
		const trackId = generateUUID();
		await this.runTrackMutation(async (scene, adapter) => {
			const revision = adapter.describeRevision();
			const inserts = elements.map((element) =>
				buildInsertIntent(
					{ element, placement: { mode: "explicit", trackId } },
					this.editor.media.getAssets(),
					scene.id,
					revision,
				),
			);
			const selection = this.editor.selection.getSnapshot();
			const lastId = inserts[inserts.length - 1].payload.element.id;
			await this.commitTrackCommand(
				scene,
				adapter,
				{
					kind: "timeline.batch",
					commandId: `ui-insert-track-${generateUUID()}`,
					sceneId: scene.id,
					expectedRevision: revision,
					payload: {
						payloadVersion: 1,
						operations: [
							{
								kind: "timeline.add-track",
								payload: {
									payloadVersion: 1,
									type,
									trackId,
									placement: "default",
									...(index !== undefined ? { displayIndex: index } : {}),
								},
							},
							...inserts.map((insert) => ({
								kind: "timeline.insert" as const,
								payload: { ...insert.payload },
							})),
						],
					},
				},
				undefined,
				undefined,
				{
					previousSelection: selection,
					expectedSelection: selection,
					resolve: (document) => {
						const track = trackFromDocument(document, scene.id, trackId);
						if (
							!track ||
							inserts.some(
								(insert) =>
									!track.elements.some(
										(element) => element.id === insert.payload.element.id,
									),
							)
						)
							throw new Error(
								"Atomic insert result is missing its created elements",
							);
					},
					apply: () =>
						this.editor.selection.setSelectedElements({
							elements: [{ trackId, elementId: lastId }],
						}),
				},
			);
		});
		return trackId;
	}

	async updateElementTrim({
		elementId,
		trimStart,
		trimEnd,
		startTime,
		duration,
		ripplePolicy,
		pushHistory = true,
	}: {
		elementId: string;
		trimStart: MediaTime;
		trimEnd: MediaTime;
		startTime?: MediaTime;
		duration?: MediaTime;
		ripplePolicy?: "close" | "leave";
		pushHistory?: boolean;
	}): Promise<void> {
		if (!pushHistoryIsPreviewOnly(pushHistory)) {
			const adapter = this.editor.scenes.getHeadlessAdapter();
			const scene = this.editor.scenes.getActiveSceneOrNull();
			const projectId = this.editor.project.getActiveOrNull()?.metadata.id;
			if (!adapter || !scene || !projectId) {
				throw new Error("settled trim requires an attached headless Session");
			}
			const current = () =>
				this.editor.scenes.getHeadlessAdapter() === adapter &&
				this.editor.project.getActiveOrNull()?.metadata.id === projectId &&
				this.editor.scenes.getActiveSceneOrNull()?.id === scene.id;
			const command = buildTrimEditCommand({
				sceneId: scene.id,
				elementId,
				trimStart,
				trimEnd,
				startTime,
				duration,
				ripplePolicy:
					ripplePolicy ??
					(this.editor.command.isRippleEnabled ? "close" : "leave"),
				expectedRevision: adapter.describeRevision(),
			});
			const result = await adapter.executeTimelineEdit(command, {
				isCurrent: current,
			});
			if (result.status === "unchanged" || !current()) return;
			if (result.status !== "applied") {
				throw new Error(
					`timeline.trim rejected: ${result.error.code} ${result.error.message}`,
				);
			}
			this.editor.command.pushProtocolEdit();
			this.notify();
			return;
		}

		const trackId = this.findTrackIdForElement({ elementId });
		if (!trackId) {
			return;
		}

		const nextUpdates: Partial<TimelineElement> = {
			trimStart,
			trimEnd,
		};
		if (startTime !== undefined) {
			nextUpdates.startTime = startTime;
		}
		if (duration !== undefined) {
			nextUpdates.duration = duration;
		}

		await this.updateElements({
			updates: [
				{
					trackId,
					elementId,
					patch: nextUpdates,
				},
			],
			pushHistory,
		});
	}

	async resizeElements({
		elements,
		side,
		deltaTime,
		ripplePolicy,
	}: {
		elements: readonly { trackId: string; elementId: string }[];
		side: "left" | "right";
		deltaTime: MediaTime;
		ripplePolicy?: "close" | "leave";
	}): Promise<void> {
		if (elements.length === 0) return;
		const requested = structuredClone(elements);
		await this.runTrackMutation(async (scene, adapter) => {
			await this.commitTrackCommand(scene, adapter, {
				kind: "timeline.resize",
				commandId: `ui-resize-${generateUUID()}`,
				expectedRevision: adapter.describeRevision(),
				sceneId: scene.id,
				payload: {
					payloadVersion: 1,
					elements: requested,
					side,
					deltaTime,
					ripplePolicy:
						ripplePolicy ??
						(this.editor.command.isRippleEnabled ? "close" : "leave"),
				},
			});
		});
	}

	async updateElementRetime({
		trackId,
		elementId,
		action,
		pushHistory = true,
	}: {
		trackId: string;
		elementId: string;
		action:
			| { action: "set-constant"; rate: number; maintainPitch?: boolean }
			| { action: "set-pitch"; maintainPitch: boolean }
			| { action: "clear" };
		pushHistory?: boolean;
	}): Promise<void> {
		await this.editAnimationIntents({
			edits: [{ kind: "retime", trackId, elementId, ...action }],
			pushHistory,
		});
	}

	async moveElements({
		moves,
		createTracks,
	}: {
		moves: PlannedElementMove[];
		createTracks?: PlannedTrackCreation[];
	}): Promise<void> {
		if (moves.length === 0) {
			return;
		}
		if (moves.length === 1 && (createTracks?.length ?? 0) === 0) {
			const scene = this.editor.scenes.getActiveSceneOrNull();
			const adapter = this.editor.scenes.getHeadlessAdapter();
			const projectId = this.editor.project.getActiveOrNull()?.metadata.id;
			if (!scene || !adapter || !projectId) {
				throw new Error("timeline.move requires an active headless session");
			}
			const current = () =>
				this.editor.scenes.getHeadlessAdapter() === adapter &&
				this.editor.project.getActiveOrNull()?.metadata.id === projectId &&
				this.editor.scenes.getActiveSceneOrNull()?.id === scene.id;
			const move = moves[0];
			const source = findTrackInSceneTracks({
				tracks: scene.tracks,
				trackId: move.sourceTrackId,
			});
			if (!source?.elements.some((element) => element.id === move.elementId)) {
				throw new Error("Source track or element not found");
			}

			const previousSelection = this.editor.selection.getSnapshot();
			const moveCommand = buildMoveEditCommand({
				sceneId: scene.id,
				move,
				ripplePolicy: this.editor.command.isRippleEnabled ? "close" : "leave",
				expectedRevision: adapter.describeRevision(),
			});
			const emptyTracks = [...scene.tracks.overlay, ...scene.tracks.audio]
				.filter(
					(track) =>
						track.id !== move.targetTrackId &&
						(track.elements.length === 0 ||
							(track.id === move.sourceTrackId && track.elements.length === 1)),
				)
				.map((track) => track.id);
			const command: TimelineEditCommand =
				emptyTracks.length === 0
					? moveCommand
					: {
							kind: "timeline.batch",
							commandId: moveCommand.commandId,
							expectedRevision: moveCommand.expectedRevision,
							sceneId: moveCommand.sceneId,
							payload: {
								payloadVersion: 1,
								operations: [
									{
										kind: moveCommand.kind,
										payload: moveCommand.payload as unknown as Record<
											string,
											unknown
										>,
									},
									...emptyTracks.map((trackId) => ({
										kind: "timeline.remove-track" as const,
										payload: { payloadVersion: 1, trackId },
									})),
								],
							},
						};
			const result = await adapter.executeTimelineEdit(command, {
				isCurrent: current,
			});
			if (result.status === "unchanged" || !current()) return;
			if (result.status !== "applied") {
				throw new Error(
					`timeline.move rejected: ${result.error.code} ${result.error.message}`,
				);
			}
			this.editor.selection.setSelectedElements({
				elements: [
					{ trackId: moves[0].targetTrackId, elementId: moves[0].elementId },
				],
			});
			this.editor.command.pushProtocolEdit({
				previousSelection,
				selectionOverride: this.editor.selection.getSnapshot(),
			});
			this.notify();
			return;
		}

		const scene = this.editor.scenes.getActiveSceneOrNull();
		const adapter = this.editor.scenes.getHeadlessAdapter();
		if (!scene || !adapter)
			throw new Error("timeline.move requires an active headless session");
		const projectId = this.editor.project.getActiveOrNull()?.metadata.id;
		const current = () =>
			this.editor.scenes.getHeadlessAdapter() === adapter &&
			this.editor.project.getActiveOrNull()?.metadata.id === projectId &&
			this.editor.scenes.getActiveSceneOrNull()?.id === scene.id;
		const previousSelection = this.editor.selection.getSnapshot();
		const operations: TimelineBatchOperation[] = [
			...[...(createTracks ?? [])]
				.sort((first, second) => first.index - second.index)
				.map((track) => ({
					kind: "timeline.add-track" as const,
					payload: {
						payloadVersion: 1,
						trackId: track.id,
						type: track.type,
						name: DEFAULT_TRACK_NAMES[track.type],
						displayIndex: track.index,
					},
				})),
			...moves.map((move) => ({
				kind: "timeline.move" as const,
				payload: {
					payloadVersion: 1,
					elementId: move.elementId,
					sourceTrackId: move.sourceTrackId,
					toTrackId: move.targetTrackId,
					startTime: Number(move.newStartTime),
				},
			})),
		];
		const result = await adapter.executeTimelineEdit(
			{
				kind: "timeline.batch",
				commandId: `ui-move-${crypto.randomUUID()}`,
				expectedRevision: adapter.describeRevision(),
				sceneId: scene.id,
				payload: {
					payloadVersion: 1,
					operations,
					ripplePolicy: this.editor.command.isRippleEnabled ? "close" : "leave",
					pruneEmptyTracks: true,
				},
			},
			{ isCurrent: current },
		);
		if (result.status === "unchanged" || !current()) return;
		if (result.status !== "applied")
			throw new Error(
				`timeline.move rejected: ${result.error.code} ${result.error.message}`,
			);
		this.editor.selection.setSelectedElements({
			elements: moves.map((move) => ({
				trackId: move.targetTrackId,
				elementId: move.elementId,
			})),
		});
		this.editor.command.pushProtocolEdit({
			previousSelection,
			selectionOverride: this.editor.selection.getSnapshot(),
		});
		this.notify();
	}

	async toggleTrackMute({ trackId }: { trackId: string }): Promise<void> {
		await this.toggleTrackState(trackId, "muted");
	}

	async toggleTrackVisibility({ trackId }: { trackId: string }): Promise<void> {
		await this.toggleTrackState(trackId, "hidden");
	}

	async splitElements({
		elements,
		splitTime,
		retainSide = "both",
	}: {
		elements: { trackId: string; elementId: string }[];
		splitTime: MediaTime;
		retainSide?: "both" | "left" | "right";
	}): Promise<{ trackId: string; elementId: string }[]> {
		const scene = this.editor.scenes.getActiveSceneOrNull();
		const adapter = this.editor.scenes.getHeadlessAdapter();
		const projectId = this.editor.project.getActiveOrNull()?.metadata.id;
		if (!scene || !adapter || !projectId)
			throw new Error("timeline.split requires an active headless session");
		const current = () =>
			this.editor.scenes.getHeadlessAdapter() === adapter &&
			this.editor.project.getActiveOrNull()?.metadata.id === projectId &&
			this.editor.scenes.getActiveSceneOrNull()?.id === scene.id;
		const selected = new Set(
			elements.map((element) => `${element.trackId}\u0000${element.elementId}`),
		);
		const operations: TimelineBatchOperation[] = [];
		const expectedRight: { trackId: string; elementId: string }[] = [];
		for (const track of [
			...scene.tracks.overlay,
			scene.tracks.main,
			...scene.tracks.audio,
		]) {
			for (const element of track.elements) {
				if (
					!selected.has(`${track.id}\u0000${element.id}`) ||
					splitTime <= element.startTime ||
					splitTime >= element.startTime + element.duration
				)
					continue;
				const rightElementId = generateUUID();
				operations.push({
					kind: "timeline.split",
					payload: {
						payloadVersion: 1,
						elementId: element.id,
						sourceTrackId: track.id,
						splitAtTime: Number(splitTime),
						rightElementId,
						retainSide,
					},
				});
				if (retainSide !== "left")
					expectedRight.push({ trackId: track.id, elementId: rightElementId });
			}
		}
		if (operations.length === 0) return [];
		const previousSelection = this.editor.selection.getSnapshot();
		const result = await adapter.executeTimelineEdit(
			{
				kind: "timeline.batch",
				commandId: `ui-split-${generateUUID()}`,
				sceneId: scene.id,
				expectedRevision: adapter.describeRevision(),
				payload: {
					payloadVersion: 1,
					operations,
					ripplePolicy: this.editor.command.isRippleEnabled ? "close" : "leave",
					pruneEmptyTracks: true,
				},
			},
			{ isCurrent: current },
		);
		if (result.status === "unchanged" || !current()) return [];
		if (result.status !== "applied")
			throw new Error(
				`timeline.split rejected: ${result.error.code} ${result.error.message}`,
			);
		const entry = result.document.scenes.find(
			(entry) => entry.sceneId === scene.id,
		);
		const payload = entry?.payload;
		const resolved =
			payload && typeof payload === "object" && "scenePayload" in payload
				? payload.scenePayload
				: payload;
		const tracks =
			resolved && typeof resolved === "object" && "tracks" in resolved
				? (resolved.tracks as SceneTracks)
				: undefined;
		const right = expectedRight.filter(
			(reference) =>
				tracks &&
				findTrackInSceneTracks({
					tracks,
					trackId: reference.trackId,
				})?.elements.some((element) => element.id === reference.elementId),
		);
		if (right.length > 0)
			this.editor.selection.setSelectedElements({ elements: right });
		this.editor.command.pushProtocolEdit({
			previousSelection,
			selectionOverride: this.editor.selection.getSnapshot(),
		});
		this.notify();
		return right;
	}
	isFreezeFrameInProgress(): boolean {
		return this.freezeFrameBusy;
	}

	async freezeFrame({
		trackId,
		elementId,
		time,
		duration,
	}: {
		trackId: string;
		elementId: string;
		time?: MediaTime;
		duration?: MediaTime;
	}): Promise<string> {
		if (this.freezeFrameBusy)
			throw new Error("A freeze frame is already being generated");
		const project = this.editor.project.getActive();
		const scene = this.editor.scenes.getActiveScene();
		const adapter = this.editor.scenes.getHeadlessAdapter();
		if (!adapter)
			throw new Error("Freeze frame requires an active headless Session");
		const selected = this.getElementsWithTracks({
			elements: [{ trackId, elementId }],
		})[0];
		if (selected?.track.type !== "video" || selected.element.type !== "video")
			throw new Error("Select one video clip");
		const video = selected.element;
		const asset = this.editor.media
			.getAssets()
			.find((item) => item.id === video.mediaId);
		if (!asset || asset.type !== "video")
			throw new Error("Video source is unavailable");
		const requestedTime = time ?? this.editor.playback.getCurrentTime();
		const requestedDuration = duration ?? mediaTimeFromSeconds({ seconds: 5 });
		const end = video.startTime + video.duration;
		if (
			!Number.isFinite(requestedTime) ||
			requestedTime < video.startTime ||
			requestedTime > end ||
			!Number.isFinite(requestedDuration) ||
			requestedDuration <= 0
		)
			throw new Error("Invalid freeze-frame time or duration");
		const fps = { ...project.settings.fps };
		const at = roundMediaTime({ time: requestedTime });
		const hold = roundFrameTime({ time: requestedDuration, fps });
		if (hold <= 0)
			throw new Error("Freeze-frame duration must be at least one frame");
		if (
			resolveTransitionsAtTime({ track: selected.track, time: at }).some(
				(item) =>
					item.elementA.id === elementId || item.elementB.id === elementId,
			)
		) {
			throw new Error(
				"Freeze frame within an active transition is not supported",
			);
		}
		const captureTime =
			at === end
				? video.startTime +
					lastFrameMediaTime({ duration: video.duration, fps })
				: at;
		const canvasSize = { ...project.settings.canvasSize };
		const panoramaPreviewOverrides = new Map(
			[...this.getPanoramaPreviewOverrides()].map(([id, view]) => [
				id,
				{ ...view },
			]),
		);
		const expectedRevision = adapter.describeRevision();
		const expectedTracks = scene.tracks;
		const expectedSourceTrack = selected.track;
		const expectedVideo = video;
		const expectedAssetSource = asset.source;
		const isCurrent = () => {
			const currentScene = this.editor.scenes.getActiveSceneOrNull();
			const currentProject = this.editor.project.getActiveOrNull();
			const currentSourceTrack = currentScene
				? findTrackInSceneTracks({ tracks: currentScene.tracks, trackId })
				: undefined;
			return (
				this.editor.scenes.getHeadlessAdapter() === adapter &&
				currentProject?.metadata.id === project.metadata.id &&
				currentScene?.id === scene.id &&
				currentScene.tracks === expectedTracks &&
				currentSourceTrack === expectedSourceTrack &&
				currentSourceTrack?.elements.find((item) => item.id === elementId) ===
					expectedVideo &&
				currentProject.settings.fps.numerator === fps.numerator &&
				currentProject.settings.fps.denominator === fps.denominator &&
				currentProject.settings.canvasSize.width === canvasSize.width &&
				currentProject.settings.canvasSize.height === canvasSize.height &&
				this.editor.media.getAssets().find((item) => item.id === video.mediaId)
					?.source === expectedAssetSource &&
				adapter.describeRevision() === expectedRevision
			);
		};
		const previousSelection = this.editor.selection.getSnapshot();
		this.freezeFrameBusy = true;
		this.editor.playback.pause();
		this.notify();
		let committed = false;
		let url: string | undefined;
		try {
			const blob = await captureFreezeFrame({
				projectId: project.metadata.id,
				trackId,
				element: video,
				asset,
				time: roundMediaTime({ time: captureTime }),
				canvasSize,
				panoramaPreviewOverrides,
			});
			const thumbnail = await generateImageThumbnailFromBlob({ blob });
			if (!isCurrent())
				throw new Error("The video changed while preparing its freeze frame");
			const timestamp = formatTimecodeSafe({
				time: captureTime - video.startTime,
				format: "HH:MM:SS:FF",
				rate: fps,
			}).replaceAll(":", "-");
			const file = new File([blob], `${video.name} - Freeze ${timestamp}.png`, {
				type: "image/png",
			});
			url = URL.createObjectURL(file);
			const imageAsset: MediaAsset = {
				id: generateUUID(),
				name: file.name,
				type: "image",
				size: file.size,
				lastModified: file.lastModified,
				source: { kind: "file", file },
				url,
				...thumbnail,
			};
			const targetTrackId = generateUUID();
			const sourceIndex =
				trackId === expectedTracks.main.id
					? expectedTracks.overlay.length
					: expectedTracks.overlay.findIndex((item) => item.id === trackId);
			if (sourceIndex < 0) throw new Error("The source track is unavailable");
			const insert = buildInsertIntent(
				{
					element: {
						type: "image",
						mediaId: imageAsset.id,
						name: file.name,
						startTime: at,
						duration: hold,
						trimStart: ZERO_MEDIA_TIME,
						trimEnd: ZERO_MEDIA_TIME,
						params: {},
					},
					placement: { mode: "explicit", trackId: targetTrackId },
				} as InsertElementParams,
				[...this.editor.media.getAssets(), imageAsset],
				scene.id,
				expectedRevision,
			);
			const operations: readonly ProjectTransactionOperation[] = [
				{
					op: "scene.edit-timeline",
					sceneId: scene.id,
					operations: [
						{
							kind: "timeline.add-track",
							payload: {
								payloadVersion: 1,
								type: "video",
								trackId: targetTrackId,
								displayIndex: sourceIndex,
								placement: "default",
							},
						},
						{ kind: "timeline.insert", payload: { ...insert.payload } },
					],
				},
			];
			const selectionOverride = {
				...previousSelection,
				selectedElements: [
					{ trackId: targetTrackId, elementId: insert.payload.element.id },
				],
				selectedKeyframes: [],
				keyframeSelectionAnchor: null,
				selectedMaskPoints: null,
				selectedTransition: null,
			};
			await this.editor.media.importMediaWithOperations({
				projectId: project.metadata.id,
				assets: [imageAsset],
				operations,
				isCurrent,
				selection: {
					previousSelection,
					selectionOverride,
					previousSceneId: scene.id,
					sceneId: scene.id,
				},
			});
			committed = true;
			if (
				this.editor.scenes.getHeadlessAdapter() === adapter &&
				this.editor.project.getActiveOrNull()?.metadata.id ===
					project.metadata.id &&
				this.editor.scenes.getActiveSceneOrNull()?.id === scene.id
			) {
				this.editor.selection.setSelectedElements({
					elements: [
						{ trackId: targetTrackId, elementId: insert.payload.element.id },
					],
				});
				this.editor.playback.seek({ time: at });
				this.notify();
			}
			return insert.payload.element.id;
		} catch (error) {
			if (!committed && url) URL.revokeObjectURL(url);
			throw error;
		} finally {
			this.freezeFrameBusy = false;
			this.notify();
		}
	}

	getTotalDuration(): MediaTime {
		const activeScene = this.editor.scenes.getActiveSceneOrNull();
		if (!activeScene) {
			return ZERO_MEDIA_TIME;
		}

		return calculateTotalDuration({ tracks: activeScene.tracks });
	}

	getLastFrameTime(): MediaTime {
		const duration = this.getTotalDuration();
		const fps = this.editor.project.getActive()?.settings.fps;
		if (!fps || duration <= 0) return duration;
		return lastFrameMediaTime({ duration, fps });
	}

	getTrackById({ trackId }: { trackId: string }): TimelineTrack | null {
		const activeScene = this.editor.scenes.getActiveSceneOrNull();
		if (!activeScene) {
			return null;
		}

		return findTrackInSceneTracks({ tracks: activeScene.tracks, trackId });
	}

	getElementsWithTracks({
		elements,
	}: {
		elements: { trackId: string; elementId: string }[];
	}): Array<{ track: TimelineTrack; element: TimelineElement }> {
		const activeScene = this.editor.scenes.getActiveSceneOrNull();
		return activeScene
			? resolveElementsWithTracks({ tracks: activeScene.tracks, elements })
			: [];
	}

	async deleteElements({
		elements,
	}: {
		elements: { trackId: string; elementId: string }[];
	}): Promise<void> {
		if (elements.length === 0) return;
		const scene = this.editor.scenes.getActiveSceneOrNull();
		const adapter = this.editor.scenes.getHeadlessAdapter();
		const projectId = this.editor.project.getActiveOrNull()?.metadata.id;
		if (!scene || !adapter || !projectId)
			throw new Error("timeline.delete requires an active headless session");
		const current = () =>
			this.editor.scenes.getHeadlessAdapter() === adapter &&
			this.editor.project.getActiveOrNull()?.metadata.id === projectId &&
			this.editor.scenes.getActiveSceneOrNull()?.id === scene.id;
		const targets = new Map<string, { trackId: string; elementId: string }>();
		for (const reference of elements) {
			const track = findTrackInSceneTracks({
				tracks: scene.tracks,
				trackId: reference.trackId,
			});
			if (track?.elements.some((element) => element.id === reference.elementId))
				targets.set(
					`${reference.trackId}\u0000${reference.elementId}`,
					reference,
				);
		}
		if (targets.size === 0) return;
		for (const reference of targets.values()) {
			this.discardPreviewForElement({ elementId: reference.elementId });
		}
		const previousSelection = this.editor.selection.getSnapshot();
		const result = await adapter.executeTimelineEdit(
			{
				kind: "timeline.batch",
				commandId: `ui-delete-${generateUUID()}`,
				expectedRevision: adapter.describeRevision(),
				sceneId: scene.id,
				payload: {
					payloadVersion: 1,
					ripplePolicy: this.editor.command.isRippleEnabled ? "close" : "leave",
					pruneEmptyTracks: true,
					operations: [...targets.values()].map((reference) => ({
						kind: "timeline.delete" as const,
						payload: {
							payloadVersion: 1,
							elementId: reference.elementId,
							sourceTrackId: reference.trackId,
							removeConnectedTransitions: true,
						},
					})),
				},
			},
			{ isCurrent: current },
		);
		if (result.status === "unchanged" || !current()) return;
		if (result.status !== "applied")
			throw new Error(
				`timeline.delete rejected: ${result.error.code} ${result.error.message}`,
			);
		for (const { elementId } of targets.values()) {
			removeElementTrackingHistory(elementId);
			useTrackingStore.getState().removeElementResults(elementId);
		}
		this.editor.selection.clearSelection();
		this.editor.command.pushProtocolEdit({
			previousSelection,
			selectionOverride: this.editor.selection.getSnapshot(),
			deletedElementIds: [...targets.values()].map(
				({ elementId }) => elementId,
			),
		});
		this.notify();
	}

	async toggleSourceAudioSeparation({
		trackId,
		elementId,
	}: {
		trackId: string;
		elementId: string;
	}): Promise<void> {
		const audioElementId = generateUUID();
		const newTrackId = generateUUID();
		await this.runTrackMutation(async (scene, adapter) => {
			const source = elementInTracks(scene.tracks, trackId, elementId);
			if (!source || source.type !== "video") return;
			const asset = this.editor.media
				.getAssets()
				.find((asset) => asset.id === source.mediaId);
			const command: TimelineEditCommand = {
				kind: "timeline.toggle-source-audio",
				commandId: `ui-source-audio-${generateUUID()}`,
				expectedRevision: adapter.describeRevision(),
				sceneId: scene.id,
				payload: {
					payloadVersion: 1,
					elementId,
					sourceTrackId: trackId,
					audioElementId,
					newTrackId,
					mediaAvailable: !!asset,
					...(asset?.hasAudio !== undefined
						? { mediaHasAudio: asset.hasAudio }
						: {}),
				},
			};
			await this.commitTrackCommand(
				scene,
				adapter,
				command,
				undefined,
				(pending, document) => {
					const current = elementInTracks(
						documentScene(document, scene.id).tracks,
						trackId,
						elementId,
					);
					const mediaId =
						current && "mediaId" in current ? current.mediaId : undefined;
					const media = this.editor.media
						.getAssets()
						.find((asset) => asset.id === mediaId);
					return {
						...pending,
						kind: "timeline.toggle-source-audio",
						payload: {
							payloadVersion: 1,
							elementId,
							sourceTrackId: trackId,
							audioElementId,
							newTrackId,
							mediaAvailable: !!media,
							...(media?.hasAudio !== undefined
								? { mediaHasAudio: media.hasAudio }
								: {}),
						},
					};
				},
			);
		});
	}

	async editElement({
		trackId,
		elementId,
		intent,
	}: {
		trackId: string;
		elementId: string;
		intent: TimelineEditElementAction;
	}): Promise<void> {
		const requested = structuredClone(intent);
		await this.runTrackMutation(async (scene, adapter) => {
			const selection = this.editor.selection.getSnapshot();
			await this.commitTrackCommand(
				scene,
				adapter,
				{
					kind: "timeline.edit-element",
					commandId: `ui-element-${generateUUID()}`,
					expectedRevision: adapter.describeRevision(),
					sceneId: scene.id,
					payload: {
						payloadVersion: 1,
						sourceTrackId: trackId,
						elementId,
						...requested,
					},
				},
				undefined,
				undefined,
				{
					previousSelection: selection,
					expectedSelection: selection,
					resolve: (document) => {
						if (
							!trackFromDocument(document, scene.id, trackId).elements.some(
								(element) => element.id === elementId,
							)
						)
							throw new Error(
								"Element edit result is missing its source-qualified target",
							);
					},
					apply: () => undefined,
				},
			);
		});
	}

	async importAndReplaceMedia({
		trackId,
		elementId,
		prepare,
	}: {
		trackId: string;
		elementId: string;
		prepare: () => Promise<MediaAsset | null>;
	}): Promise<boolean> {
		const projectId = this.editor.project.getActive().metadata.id;
		const scene = this.editor.scenes.getActiveScene();
		const adapter = this.editor.scenes.getHeadlessAdapter();
		if (!adapter)
			throw new Error("Media replacement requires an active Session");
		const target = findTrackInSceneTracks({
			tracks: scene.tracks,
			trackId,
		})?.elements.find((element) => element.id === elementId);
		if (!target || !("mediaId" in target))
			throw new Error("Media replacement target is unavailable");
		const revision = adapter.describeRevision();
		const selection = this.editor.selection.getSnapshot();
		const current = () =>
			this.editor.scenes.getHeadlessAdapter() === adapter &&
			this.editor.project.getActiveOrNull()?.metadata.id === projectId &&
			this.editor.scenes.getActiveSceneOrNull()?.id === scene.id &&
			this.editor.scenes.getActiveSceneOrNull()?.tracks === scene.tracks &&
			adapter.describeRevision() === revision;
		const asset = await prepare();
		if (!asset) return false;
		let committed = false;
		try {
			if (!current())
				throw new Error("Media replacement target changed during preparation");
			const imported = await this.editor.media.importMediaWithOperations({
				projectId,
				assets: [asset],
				isCurrent: current,
				selection: {
					previousSelection: selection,
					selectionOverride: selection,
					previousSceneId: scene.id,
					sceneId: scene.id,
				},
				operations: [
					{
						op: "scene.edit-timeline",
						sceneId: scene.id,
						operations: [
							{
								kind: "timeline.edit-element",
								payload: {
									payloadVersion: 1,
									sourceTrackId: trackId,
									elementId,
									action: "replace-media",
									mediaId: asset.id,
									mediaType: asset.type,
									trimStart: ZERO_MEDIA_TIME,
									trimEnd: ZERO_MEDIA_TIME,
									name: asset.name,
								},
							},
						],
					},
				],
			});
			committed = true;
			if (
				this.editor.scenes.getHeadlessAdapter() === adapter &&
				this.editor.project.getActiveOrNull()?.metadata.id === projectId
			) {
				const saved = imported.assets.find((entry) => entry.id === asset.id);
				if (saved)
					this.editor.media.startMediaAssetBackgroundTask({
						projectId,
						sourceAsset: asset,
						targetAssetId: saved.id,
					});
			} else discardMediaAssetBackgroundTask({ asset });
			return true;
		} catch (error) {
			if (!committed) discardMediaAssetBackgroundTask({ asset });
			throw error;
		}
	}

	async updateElements({
		updates,
		pushHistory = true,
	}: {
		updates: Array<{
			trackId: string;
			elementId: string;
			patch: Partial<TimelineElement>;
		}>;
		pushHistory?: boolean;
	}): Promise<void> {
		if (updates.length === 0) return;
		if (
			!pushHistory &&
			updates.every(({ patch }) =>
				Object.keys(patch).every((key) =>
					["trimStart", "trimEnd", "startTime", "duration"].includes(key),
				),
			)
		) {
			this.previewElements({
				updates: updates.map(({ trackId, elementId, patch }) => ({
					trackId,
					elementId,
					updates: patch,
				})),
			});
			return;
		}
		if (
			updates.some(
				({ patch }) =>
					"animations" in patch || "retime" in patch || "movements" in patch,
			)
		)
			throw new Error(
				"Animation, retime and movement updates require semantic intents; use the matching intent API",
			);
		if (updates.every(isParameterOnlyUpdate)) {
			await this.commitParameterUpdates(updates, pushHistory);
			return;
		}
		if (updates.every(isEffectOnlyUpdate)) {
			await this.commitEffectUpdates(updates, pushHistory);
			return;
		}
		if (updates.every(isMaskOnlyUpdate)) {
			await this.commitMaskUpdates(updates, pushHistory);
			return;
		}
		if (updates.every(isElementStateOnlyUpdate)) {
			await this.runTrackMutation(async (scene, adapter) => {
				const operations = elementStateOperations(scene.tracks, updates);
				if (operations.length === 0) return;
				await this.commitContributionCommand(scene, adapter, {
					kind: "timeline.batch",
					commandId: `ui-element-state-${generateUUID()}`,
					expectedRevision: adapter.describeRevision(),
					sceneId: scene.id,
					...(pushHistory ? {} : { recordHistory: false }),
					payload: { payloadVersion: 1, operations },
				});
			});
			return;
		}
		if (
			updates.every(({ patch }) =>
				Object.keys(patch).every((key) =>
					["name", "params", "startTime", "duration"].includes(key),
				),
			)
		) {
			await this.runTrackMutation(async (scene, adapter) => {
				const operations = buildParameterOperations(
					scene.tracks,
					updates.filter(({ patch }) => "params" in patch),
				);
				for (const { trackId, elementId, patch } of updates) {
					if (patch.startTime !== undefined || patch.duration !== undefined) {
						operations.push({
							kind: "timeline.edit-element",
							payload: {
								payloadVersion: 1,
								elementId,
								sourceTrackId: trackId,
								action: "set-timing",
								...(patch.startTime !== undefined
									? { startTime: Number(patch.startTime) }
									: {}),
								...(patch.duration !== undefined
									? { duration: Number(patch.duration) }
									: {}),
							},
						});
					}
					if (patch.name !== undefined) {
						operations.push({
							kind: "timeline.edit-element",
							payload: {
								payloadVersion: 1,
								sourceTrackId: trackId,
								elementId,
								action: "set-name",
								name: patch.name,
							},
						});
					}
				}
				if (operations.length === 0) return;
				await this.commitTrackCommand(scene, adapter, {
					kind: "timeline.batch",
					commandId: `ui-element-update-${generateUUID()}`,
					expectedRevision: adapter.describeRevision(),
					sceneId: scene.id,
					...(pushHistory ? {} : { recordHistory: false }),
					payload: { payloadVersion: 1, operations },
				});
			});
			return;
		}
		throw new Error(
			"unsupported generic timeline element patch; use a typed intent API",
		);
	}

	captureSelectedElementEdit(ref: { trackId: string; elementId: string }) {
		const selected = this.editor.selection.getSelectedElements();
		if (
			selected.length !== 1 ||
			selected[0].trackId !== ref.trackId ||
			selected[0].elementId !== ref.elementId
		)
			return null;
		const element = this.getElementByRef(ref);
		const adapter = this.editor.scenes.getHeadlessAdapter();
		if (
			!element ||
			!adapter ||
			this.getPreviewElementPatches().some((p) => p.elementId === ref.elementId)
		)
			return null;
		const version = this.getVersion();
		const revision = adapter.describeRevision();
		const mediaId = "mediaId" in element ? element.mediaId : undefined;
		const asset = this.editor.media.getAssets().find((a) => a.id === mediaId);
		const sceneId = this.editor.scenes.getActiveSceneOrNull()?.id;
		const isCurrent = () =>
			this.getVersion() === version &&
			(!mediaId ||
				this.editor.media.getAssets().find((a) => a.id === mediaId) ===
					asset) &&
			this.editor.scenes.getHeadlessAdapter() === adapter &&
			adapter.describeRevision() === revision &&
			this.editor.scenes.getActiveSceneOrNull()?.id === sceneId &&
			this.editor.selection.getSelectedElements() === selected;
		return {
			params: element.params ?? {},
			isCurrent,
			mergeParams: (
				params: Record<string, number | string | boolean>,
				signal: AbortSignal,
			) =>
				this.commitParameterUpdates(
					[{ ...ref, patch: { params } }],
					true,
					() => !signal.aborted && isCurrent(),
				),
		};
	}

	private async commitParameterUpdates(
		updates: readonly ParameterElementUpdate[],
		pushHistory: boolean,
		editIsCurrent?: () => boolean,
	): Promise<boolean> {
		if (editIsCurrent && !editIsCurrent()) return false;
		const scene = this.editor.scenes.getActiveSceneOrNull();
		const adapter = this.editor.scenes.getHeadlessAdapter();
		const projectId = this.editor.project.getActiveOrNull()?.metadata.id;
		if (!scene || !adapter || !projectId)
			throw new Error(
				"timeline.set-params requires an active headless session",
			);
		const operations = buildParameterOperations(
			scene.tracks,
			updates,
			editIsCurrent ? "merge" : "replace",
		);
		if (operations.length === 0) return false;
		if (!editIsCurrent) {
			for (const { trackId, elementId } of updates) {
				this.discardParameterPreview({ trackId, elementId });
			}
		}
		const run = this.parameterCommitQueue.then(async () => {
			if (editIsCurrent && !editIsCurrent()) return false;
			if (
				this.editor.scenes.getHeadlessAdapter() !== adapter ||
				(projectId !== undefined &&
					this.editor.project.getActiveOrNull()?.metadata.id !== projectId) ||
				this.editor.scenes.getActiveSceneOrNull()?.id !== scene.id
			)
				throw new Error(
					"Parameter edit Session, project, or scene changed before commit",
				);
			const previousSelection = this.editor.selection.getSnapshot();
			const result = await adapter.executeTimelineEdit(
				{
					kind: "timeline.batch",
					commandId: `ui-params-${generateUUID()}`,
					expectedRevision: adapter.describeRevision(),
					sceneId: scene.id,
					...(pushHistory ? {} : { recordHistory: false }),
					payload: { payloadVersion: 1, operations },
				},
				{
					isCurrent: () =>
						(!editIsCurrent || editIsCurrent()) &&
						this.editor.scenes.getHeadlessAdapter() === adapter &&
						this.editor.project.getActiveOrNull()?.metadata.id === projectId &&
						this.editor.scenes.getActiveSceneOrNull()?.id === scene.id,
				},
			);
			if (result.status === "unchanged") return true;
			if (result.status !== "applied" && editIsCurrent && !editIsCurrent())
				return false;
			if (result.status !== "applied")
				throw new Error(
					`timeline.set-params rejected: ${result.error.code} ${result.error.message}`,
				);
			if (
				this.editor.scenes.getHeadlessAdapter() !== adapter ||
				this.editor.project.getActiveOrNull()?.metadata.id !== projectId ||
				this.editor.scenes.getActiveSceneOrNull()?.id !== scene.id
			)
				return false;
			for (const { trackId, elementId } of updates) {
				this.discardParameterPreview({ trackId, elementId });
			}
			if (pushHistory)
				this.editor.command.pushProtocolEdit({
					previousSelection,
					selectionOverride: this.editor.selection.getSnapshot(),
				});
			else this.editor.command.clearRedo();
			this.notify();
			return true;
		});
		this.parameterCommitQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	async addClipEffect({
		trackId,
		elementId,
		effectType,
		initialParams,
	}: {
		trackId: string;
		elementId: string;
		effectType: string;
		initialParams?: ParamValues;
	}): Promise<string> {
		const params = Object.fromEntries(
			Object.entries(initialParams ?? {}).filter(
				([, value]) => value !== undefined,
			),
		);
		this.discardEffectPreview({ trackId, elementId });
		return this.runEffectMutation("", async (scene, adapter) => {
			this.discardEffectPreview({ trackId, elementId });
			if (effectTargets(scene.tracks, trackId, elementId).length === 0)
				return "";
			const instance = buildDefaultEffectInstance({ effectType });
			const applied = await this.commitContributionCommand(scene, adapter, {
				kind: "timeline.edit-effect",
				commandId: `ui-effect-add-${generateUUID()}`,
				expectedRevision: adapter.describeRevision(),
				sceneId: scene.id,
				payload: {
					payloadVersion: 1,
					elementId,
					sourceTrackId: trackId,
					action: "add",
					effect: { ...instance, params: { ...instance.params, ...params } },
				},
			});
			return applied ? instance.id : "";
		});
	}

	async removeClipEffect({
		trackId,
		elementId,
		effectId,
	}: {
		trackId: string;
		elementId: string;
		effectId: string;
	}): Promise<void> {
		this.discardEffectPreview({ trackId, elementId });
		await this.runEffectMutation(undefined, async (scene, adapter) => {
			this.discardEffectPreview({ trackId, elementId });
			if (effectTargets(scene.tracks, trackId, elementId).length === 0) return;
			await this.commitContributionCommand(scene, adapter, {
				kind: "timeline.edit-effect",
				commandId: `ui-effect-remove-${generateUUID()}`,
				expectedRevision: adapter.describeRevision(),
				sceneId: scene.id,
				payload: {
					payloadVersion: 1,
					elementId,
					sourceTrackId: trackId,
					action: "remove",
					// Effect keyframe channels stay owned by the animation editing slice.
					effectId,
				},
			});
		});
	}

	async removeMask({
		trackId,
		elementId,
		maskId,
	}: {
		trackId: string;
		elementId: string;
		maskId: string;
	}): Promise<void> {
		await this.commitMaskAction({
			payloadVersion: 1,
			elementId,
			sourceTrackId: trackId,
			action: "remove",
			maskId,
		});
	}

	async deleteFreeformMaskPoints({
		trackId,
		elementId,
		maskId,
		pointIds,
	}: {
		trackId: string;
		elementId: string;
		maskId: string;
		pointIds: string[];
	}): Promise<void> {
		if (pointIds.length === 0) return;
		await this.commitMaskAction(
			{
				payloadVersion: 1,
				elementId,
				sourceTrackId: trackId,
				action: "delete-points",
				maskId,
				pointIds: [...pointIds],
			},
			() => this.editor.selection.clearMaskPointSelection(),
		);
	}

	async insertFreeformMaskPoint({
		trackId,
		elementId,
		maskId,
		segmentIndex,
		canvasPoint,
		bounds,
		localTime,
		segmentStartPointId,
		segmentEndPointId,
	}: {
		trackId: string;
		elementId: string;
		maskId: string;
		segmentIndex: number;
		canvasPoint: { x: number; y: number };
		bounds: ElementBounds;
		localTime: MediaTime;
		segmentStartPointId?: string;
		segmentEndPointId?: string;
	}): Promise<void> {
		await this.commitMaskPoint({
			trackId,
			elementId,
			maskId,
			segmentIndex,
			canvasPoint,
			bounds,
			localTime,
			segmentStartPointId,
			segmentEndPointId,
		});
	}

	private async commitMaskAction(
		payload: MaskCommand["payload"],
		select?: () => void,
		pushHistory = true,
	): Promise<void> {
		const requested = structuredClone(payload);
		const selectionIntent = select
			? {
					apply: select,
					expectedSelection: structuredClone(
						this.editor.selection.getSnapshot(),
					),
				}
			: undefined;
		await this.runEffectMutation(undefined, async (scene, adapter) => {
			if (!hasMaskActionTarget(scene.tracks, requested)) return;
			await this.commitContributionCommand(
				scene,
				adapter,
				{
					kind: "timeline.edit-mask",
					commandId: `ui-mask-${generateUUID()}`,
					sceneId: scene.id,
					expectedRevision: adapter.describeRevision(),
					...(pushHistory ? {} : { recordHistory: false }),
					payload: requested,
				},
				(command, document) => {
					if (
						!hasMaskActionTarget(
							documentScene(document, scene.id).tracks,
							requested,
						)
					)
						throw skippedMaskMutation;
					return command;
				},
				selectionIntent,
			);
		});
	}

	private async commitMaskPoint({
		trackId,
		elementId,
		maskId,
		canvasPoint,
		bounds,
		localTime,
		segmentIndex,
		segmentStartPointId,
		segmentEndPointId,
	}: {
		trackId: string;
		elementId: string;
		maskId: string;
		canvasPoint: { x: number; y: number };
		bounds: ElementBounds;
		localTime: MediaTime;
		segmentIndex?: number;
		segmentStartPointId?: string;
		segmentEndPointId?: string;
	}): Promise<void> {
		const pointId = generateUUID();
		if (
			segmentIndex !== undefined &&
			segmentStartPointId === undefined &&
			segmentEndPointId === undefined
		) {
			const tracks = this.getPreviewTracks();
			const mask =
				tracks &&
				maskTargets(tracks, trackId, elementId)[0]?.masks?.find(
					(candidate) => candidate.id === maskId,
				);
			if (
				mask?.type === "freeform" &&
				Number.isSafeInteger(segmentIndex) &&
				segmentIndex >= 0
			) {
				const start = mask.params.path[segmentIndex];
				const end =
					mask.params.path[segmentIndex + 1] ??
					(mask.params.closed ? mask.params.path[0] : undefined);
				if (start?.id && end?.id) {
					segmentStartPointId = start.id;
					segmentEndPointId = end.id;
				}
			}
		}
		let segmentIdentity:
			| { segmentStartPointId?: never; segmentEndPointId?: never }
			| { segmentStartPointId: string; segmentEndPointId: string };
		if (segmentStartPointId === undefined && segmentEndPointId === undefined)
			segmentIdentity = {};
		else if (
			typeof segmentStartPointId === "string" &&
			typeof segmentEndPointId === "string"
		)
			segmentIdentity = { segmentStartPointId, segmentEndPointId };
		else throw new Error("Mask segment endpoint identities must be paired");
		await this.commitMaskAction(
			{
				payloadVersion: 1,
				elementId,
				sourceTrackId: trackId,
				maskId,
				pointId,
				canvasPoint,
				bounds: {
					cx: bounds.cx,
					cy: bounds.cy,
					width: bounds.width,
					height: bounds.height,
					rotation: bounds.rotation,
				},
				localTime,
				...(segmentIndex === undefined
					? { action: "append-point" as const }
					: {
							action: "insert-point" as const,
							segmentIndex,
							...segmentIdentity,
						}),
			},
			segmentIndex === undefined
				? undefined
				: () =>
						this.editor.selection.setSelectedMaskPoints({
							selection: { trackId, elementId, maskId, pointIds: [pointId] },
						}),
		);
	}

	async appendFreeformMaskPoint(input: {
		trackId: string;
		elementId: string;
		maskId: string;
		canvasPoint: { x: number; y: number };
		bounds: ElementBounds;
		localTime: MediaTime;
	}): Promise<void> {
		await this.commitMaskPoint(input);
	}

	async updateMaskParams({
		trackId,
		elementId,
		maskId,
		params,
		localTime,
		pushHistory = true,
	}: {
		trackId: string;
		elementId: string;
		maskId: string;
		params: MaskParamPatch;
		localTime: MediaTime;
		pushHistory?: boolean;
	}): Promise<void> {
		if (Object.keys(params).length === 0) return;
		const keyframeIds = Object.fromEntries(
			Object.keys(params).map((key) => [key, generateUUID()]),
		);
		await this.commitMaskAction(
			{
				payloadVersion: 1,
				elementId,
				sourceTrackId: trackId,
				action: "params",
				maskId,
				params: params as Record<string, TimelineMaskJson>,
				localTime,
				keyframeIds,
			},
			undefined,
			pushHistory,
		);
	}

	previewMaskParams({
		trackId,
		elementId,
		maskId,
		params,
		localTime,
	}: {
		trackId: string;
		elementId: string;
		maskId: string;
		params: MaskParamPatch;
		localTime: MediaTime;
	}): void {
		const tracks = this.getPreviewTracks();
		if (!tracks) return;
		const element = maskTargets(tracks, trackId, elementId)[0];
		if (!element?.masks?.some((mask) => mask.id === maskId)) return;
		const key = `${trackId}\u0000${elementId}`;
		const current = this.effectPreviewOverlay.get(key);
		const previous =
			current && this.isCurrentEffectPreview(current) ? current : undefined;
		const intents = previous
			? (this.maskPreviewIntents.get(previous) ?? [])
			: [];
		const existing = intents.find((intent) => intent.maskId === maskId);
		const time = existing?.localTime ?? localTime;
		const patch = buildMaskParamUpdates({
			element,
			maskId,
			params: params as Partial<Mask["params"]>,
			localTime: time,
		});
		const mergedParams = { ...existing?.params, ...structuredClone(params) };
		const keyframeIds = { ...existing?.keyframeIds };
		for (const paramKey of Object.keys(params)) {
			const propertyPath = buildMaskParamPath({ maskId, paramKey });
			keyframeIds[paramKey] ??=
				getKeyframeAtTime({
					animations: patch.animations ?? element.animations,
					propertyPath,
					time,
				})?.id ?? generateUUID();
		}
		const pointChannelPrefix = `masks.${maskId}.params.path.`;
		for (const propertyPath of Object.keys(patch.animations ?? {})) {
			if (!propertyPath.startsWith(pointChannelPrefix)) continue;
			const pointParamKey = propertyPath.slice(
				`masks.${maskId}.params.`.length,
			);
			keyframeIds[pointParamKey] ??=
				getKeyframeAtTime({
					animations: patch.animations,
					propertyPath,
					time,
				})?.id ?? generateUUID();
		}
		const entry = {
			trackId,
			elementId,
			patch: { ...previous?.patch, ...patch } as Partial<TimelineElement>,
		};
		this.effectPreviewOrigins.set(entry, {
			adapter: this.editor.scenes.getHeadlessAdapter(),
			sceneId: this.editor.scenes.getActiveSceneOrNull()?.id,
		});
		this.maskPreviewIntents.set(entry, [
			...intents.filter((intent) => intent.maskId !== maskId),
			{ maskId, params: mergedParams, localTime: time, keyframeIds },
		]);
		this.effectPreviewOverlay.set(key, entry);
		this.notify();
	}

	discardMaskPreview({
		trackId,
		elementId,
		maskId,
	}: {
		trackId: string;
		elementId: string;
		maskId?: string;
	}): void {
		const key = `${trackId}\u0000${elementId}`;
		const entry = this.effectPreviewOverlay.get(key);
		if (!entry || !this.isCurrentEffectPreview(entry)) return;
		if (
			maskId &&
			!(entry.patch as Partial<MaskableElement>).masks?.some(
				(mask) => mask.id === maskId,
			) &&
			!this.maskPreviewIntents
				.get(entry)
				?.some((intent) => intent.maskId === maskId)
		)
			return;
		this.effectPreviewOverlay.delete(key);
		if ("effects" in entry.patch) {
			const retained = {
				trackId,
				elementId,
				patch: {
					effects: (entry.patch as Partial<VisualElement>).effects,
				} as Partial<TimelineElement>,
			};
			const origin = this.effectPreviewOrigins.get(entry);
			if (origin) this.effectPreviewOrigins.set(retained, origin);
			this.effectPreviewOverlay.set(key, retained);
		}
		this.notify();
	}

	discardEffectPreview({
		trackId,
		elementId,
		effectId,
	}: {
		trackId: string;
		elementId: string;
		effectId?: string;
	}): void {
		const key = `${trackId}\u0000${elementId}`;
		let changed = false;
		const legacy = this.previewOverlay.get(elementId);
		if (legacy && "effects" in legacy) {
			const effects = (legacy as Partial<VisualElement>).effects;
			if (
				!effectId ||
				!Array.isArray(effects) ||
				effects.some((effect) => effect.id === effectId)
			) {
				const { effects: _effects, ...rest } = legacy as Partial<VisualElement>;
				if (Object.keys(rest).length === 0) {
					this.previewOverlay.delete(elementId);
				} else {
					this.previewOverlay.set(elementId, rest);
				}
				changed = true;
			}
		}
		const entry = this.effectPreviewOverlay.get(key);
		if (entry && "effects" in entry.patch) {
			const effects = (entry.patch as Partial<VisualElement>).effects;
			if (
				!effectId ||
				!Array.isArray(effects) ||
				effects.some((effect) => effect.id === effectId)
			) {
				this.effectPreviewOverlay.delete(key);
				const { effects: _effects, ...rest } =
					entry.patch as Partial<VisualElement>;
				const intents = this.maskPreviewIntents.get(entry);
				if (Object.keys(rest).length > 0 || intents) {
					const retained = {
						trackId,
						elementId,
						patch: rest as Partial<TimelineElement>,
					};
					const origin = this.effectPreviewOrigins.get(entry);
					if (origin) this.effectPreviewOrigins.set(retained, origin);
					if (intents) this.maskPreviewIntents.set(retained, intents);
					this.effectPreviewOverlay.set(key, retained);
				} else {
					this.effectPreviewOrigins.delete(entry);
					this.maskPreviewIntents.delete(entry);
				}
				changed = true;
			}
		}
		if (!changed) return;
		this.notify();
	}

	discardParameterPreview({
		trackId,
		elementId,
	}: {
		trackId: string;
		elementId: string;
	}): void {
		const key = `${trackId}\u0000${elementId}`;
		let changed = false;
		const legacy = this.previewOverlay.get(elementId);
		if (legacy && "params" in legacy) {
			const { params: _params, ...rest } = legacy;
			if (Object.keys(rest).length === 0) {
				this.previewOverlay.delete(elementId);
			} else {
				this.previewOverlay.set(elementId, rest);
			}
			changed = true;
		}
		const entry = this.effectPreviewOverlay.get(key);
		if (entry && "params" in entry.patch) {
			this.effectPreviewOverlay.delete(key);
			const { params: _params, ...rest } = entry.patch;
			const intents = this.maskPreviewIntents.get(entry);
			if (Object.keys(rest).length > 0 || intents) {
				const retained = {
					trackId,
					elementId,
					patch: rest as Partial<TimelineElement>,
				};
				const origin = this.effectPreviewOrigins.get(entry);
				if (origin) this.effectPreviewOrigins.set(retained, origin);
				if (intents) this.maskPreviewIntents.set(retained, intents);
				this.effectPreviewOverlay.set(key, retained);
			} else {
				this.effectPreviewOrigins.delete(entry);
				this.maskPreviewIntents.delete(entry);
			}
			changed = true;
		}
		if (!changed) return;
		this.notify();
	}

	async updateClipEffectParams({
		trackId,
		elementId,
		effectId,
		params,
		pushHistory = true,
	}: {
		trackId: string;
		elementId: string;
		effectId: string;
		params: Partial<ParamValues>;
		pushHistory?: boolean;
	}): Promise<void> {
		const definedParams = Object.fromEntries(
			Object.entries(params).filter(
				(entry): entry is [string, ParamValue] => entry[1] !== undefined,
			),
		);
		this.discardEffectPreview({ trackId, elementId });
		await this.runEffectMutation(undefined, async (scene, adapter) => {
			this.discardEffectPreview({ trackId, elementId });
			if (effectTargets(scene.tracks, trackId, elementId).length === 0) return;
			await this.commitContributionCommand(scene, adapter, {
				kind: "timeline.edit-effect",
				commandId: `ui-effect-params-${generateUUID()}`,
				expectedRevision: adapter.describeRevision(),
				sceneId: scene.id,
				...(pushHistory ? {} : { recordHistory: false }),
				payload: {
					payloadVersion: 1,
					elementId,
					sourceTrackId: trackId,
					action: "params",
					effectId,
					params: definedParams,
				},
			});
		});
	}

	async toggleClipEffect({
		trackId,
		elementId,
		effectId,
	}: {
		trackId: string;
		elementId: string;
		effectId: string;
	}): Promise<void> {
		this.discardEffectPreview({ trackId, elementId });
		await this.runEffectMutation(undefined, async (scene, adapter) => {
			this.discardEffectPreview({ trackId, elementId });
			if (effectTargets(scene.tracks, trackId, elementId).length === 0) return;
			await this.commitContributionCommand(
				scene,
				adapter,
				{
					kind: "timeline.edit-effect",
					commandId: `ui-effect-toggle-${generateUUID()}`,
					expectedRevision: adapter.describeRevision(),
					sceneId: scene.id,
					payload: {
						payloadVersion: 1,
						elementId,
						sourceTrackId: trackId,
						action: "set-enabled",
						effectId,
						enabled: true,
					},
				},
				(pending, document) => {
					const target = effectTargets(
						documentScene(document, scene.id).tracks,
						trackId,
						elementId,
					)[0];
					const effect = Array.isArray(target?.effects)
						? target.effects.find((candidate) => candidate?.id === effectId)
						: undefined;
					return {
						...pending,
						kind: "timeline.edit-effect",
						payload: {
							payloadVersion: 1,
							elementId,
							sourceTrackId: trackId,
							action: "set-enabled",
							effectId,
							enabled: effect ? !effect.enabled : true,
						},
					};
				},
			);
		});
	}

	async toggleMaskInverted({
		trackId,
		elementId,
		maskId,
	}: {
		trackId: string;
		elementId: string;
		maskId: string;
	}): Promise<void> {
		await this.runEffectMutation(undefined, async (scene, adapter) => {
			if (
				!maskTargets(scene.tracks, trackId, elementId).some((element) =>
					element.masks?.some((mask) => mask.id === maskId),
				)
			)
				return;
			await this.commitContributionCommand(
				scene,
				adapter,
				{
					kind: "timeline.edit-mask",
					commandId: `ui-mask-invert-${generateUUID()}`,
					sceneId: scene.id,
					expectedRevision: adapter.describeRevision(),
					payload: {
						payloadVersion: 1,
						elementId,
						sourceTrackId: trackId,
						action: "set-inverted",
						maskId,
						inverted: true,
					},
				},
				(pending, document) => {
					const mask = maskTargets(
						documentScene(document, scene.id).tracks,
						trackId,
						elementId,
					)[0]?.masks?.find((mask) => mask.id === maskId);
					if (!mask) throw skippedMaskMutation;
					return {
						...pending,
						kind: "timeline.edit-mask",
						payload: {
							payloadVersion: 1,
							elementId,
							sourceTrackId: trackId,
							action: "set-inverted",
							maskId,
							inverted: !mask?.params.inverted,
						},
					};
				},
			);
		});
	}

	async reorderClipEffects({
		trackId,
		elementId,
		fromIndex,
		toIndex,
	}: {
		trackId: string;
		elementId: string;
		fromIndex: number;
		toIndex: number;
	}): Promise<void> {
		this.discardEffectPreview({ trackId, elementId });
		await this.runEffectMutation(undefined, async (scene, adapter) => {
			this.discardEffectPreview({ trackId, elementId });
			const targets = effectTargets(scene.tracks, trackId, elementId);
			if (targets.length === 0) return;
			if (
				!Number.isSafeInteger(fromIndex) ||
				fromIndex < 0 ||
				!Number.isSafeInteger(toIndex) ||
				toIndex < 0
			)
				throw new Error(
					"Effect reorder indices must be nonnegative safe integers",
				);
			if (
				fromIndex === toIndex &&
				targets.every(
					(target) =>
						Array.isArray(target.effects) && fromIndex < target.effects.length,
				)
			)
				return;
			await this.commitContributionCommand(scene, adapter, {
				kind: "timeline.edit-effect",
				commandId: `ui-effect-reorder-${generateUUID()}`,
				expectedRevision: adapter.describeRevision(),
				sceneId: scene.id,
				payload: {
					payloadVersion: 1,
					elementId,
					sourceTrackId: trackId,
					action: "reorder",
					fromIndex,
					toIndex,
				},
			});
		});
	}
	private buildAnimationIntentOperation(
		scene: TScene,
		intent: AnimationIntent,
	): TimelineBatchOperation {
		const track = findTrackInSceneTracks({
			tracks: scene.tracks,
			trackId: intent.trackId,
		});
		const element = track?.elements.find(({ id }) => id === intent.elementId);
		if (!element)
			throw new Error(
				`Animation target ${intent.trackId}/${intent.elementId} is no longer available`,
			);
		if (intent.kind === "retime") {
			const {
				kind: _kind,
				trackId,
				elementId,
				gestureToken: _token,
				...action
			} = intent;
			const payload = {
				payloadVersion: 1,
				sourceTrackId: trackId,
				elementId,
				...action,
			} as TimelineEditRetimePayload;
			return { kind: "timeline.edit-retime", payload: { ...payload } };
		}
		const {
			kind: _kind,
			trackId,
			elementId,
			gestureToken: _token,
			precision,
			...action
		} = intent;
		const resolvedDescriptor = (
			propertyPath: string,
			descriptorPrecision?: TimelineAnimationPrecision,
		) => {
			const descriptor = buildAnimationDescriptor({
				element,
				propertyPath,
				...(descriptorPrecision ? { precision: descriptorPrecision } : {}),
			});
			if (!descriptor)
				throw new Error(
					`No registered animation descriptor for ${element.type}:${propertyPath}`,
				);
			return descriptor;
		};
		const normalizedAction =
			action.action === "paste"
				? {
						...action,
						items: action.items.map((item) =>
							item.propertyPath === RETIME_SPEED_PATH
								? item
								: {
										...item,
										descriptor: resolvedDescriptor(item.propertyPath),
									},
						),
					}
				: {
						...action,
						descriptor: resolvedDescriptor(action.propertyPath, precision),
					};
		const payload = {
			payloadVersion: 1,
			sourceTrackId: trackId,
			elementId,
			...normalizedAction,
		} as TimelineEditAnimationPayload;
		return { kind: "timeline.edit-animation", payload: { ...payload } };
	}

	private animationSelectionPublication(
		expectedSelection: EditorSelectionSnapshot,
		requestedSelection = expectedSelection.selectedKeyframes,
		previousSelection?: EditorSelectionSnapshot,
	) {
		return {
			expectedSelection,
			previousSelection,
			apply: () => {
				const keyframes = requestedSelection.filter((reference) => {
					const element = this.getElementByRef(reference);
					return (
						element &&
						getKeyframeById({
							element,
							propertyPath: reference.propertyPath,
							keyframeId: reference.keyframeId,
						})
					);
				});
				if (
					JSON.stringify(keyframes) !==
					JSON.stringify(this.editor.selection.getSelectedKeyframes())
				)
					this.editor.selection.setSelectedKeyframes({ keyframes });
			},
		};
	}

	async editMovementIntents({
		edits,
		pushHistory = true,
		selectMovement,
	}: {
		edits: readonly MovementIntent[];
		pushHistory?: boolean;
		selectMovement?: SelectedMovementSelection | null;
	}): Promise<void> {
		if (edits.length === 0) return;
		const requested = structuredClone(edits);
		const expectedSelection = this.editor.selection.getSnapshot();
		const requestedMovement =
			selectMovement === undefined
				? expectedSelection.selectedMovement
				: selectMovement;
		await this.runEffectMutation(undefined, async (scene, adapter) => {
			const operations: TimelineBatchOperation[] = requested.map(
				({ trackId, elementId, ...action }) => ({
					kind: "timeline.edit-movement",
					payload: {
						payloadVersion: 1,
						sourceTrackId: trackId,
						elementId,
						...action,
					},
				}),
			);
			await this.commitContributionCommand(
				scene,
				adapter,
				{
					kind: "timeline.batch",
					commandId: `ui-movement-${generateUUID()}`,
					expectedRevision: adapter.describeRevision(),
					sceneId: scene.id,
					...(pushHistory ? {} : { recordHistory: false }),
					payload: { payloadVersion: 1, operations, ripplePolicy: "leave" },
				},
				undefined,
				{
					expectedSelection,
					apply: () => {
						if (!requestedMovement) {
							useMovementStore.getState().clearSelection();
							return;
						}
						const element = this.getElementByRef(requestedMovement);
						const exists =
							element &&
							"movements" in element &&
							element.movements?.some(
								({ id }) => id === requestedMovement.movementId,
							);
						useMovementStore.getState().selectMovement(
							exists
								? {
										trackId: requestedMovement.trackId,
										elementId: requestedMovement.elementId,
									}
								: null,
							exists ? requestedMovement.movementId : null,
						);
					},
				},
			);
		});
	}

	private expandCoupledPanoramaLensIntents(
		scene: TScene,
		intents: readonly AnimationIntent[],
	): AnimationIntent[] {
		const lensPairs = new Map<
			string,
			{
				fov?: Extract<
					AnimationIntent,
					{ kind: "animation"; action: "property-value" }
				>;
				distortion?: Extract<
					AnimationIntent,
					{ kind: "animation"; action: "property-value" }
				>;
			}
		>();
		for (const intent of intents) {
			if (intent.kind !== "animation" || intent.action !== "property-value")
				continue;
			if (
				intent.propertyPath !== "panorama.fov" &&
				intent.propertyPath !== "panorama.distortion"
			)
				continue;
			const key = `${intent.trackId}\u0000${intent.elementId}`;
			const entry = lensPairs.get(key) ?? {};
			if (intent.propertyPath === "panorama.fov") entry.fov = intent;
			else entry.distortion = intent;
			lensPairs.set(key, entry);
		}

		const replacements = new Map<AnimationIntent, AnimationIntent[]>();
		for (const pair of lensPairs.values()) {
			if (!pair.fov || !pair.distortion) continue;
			const { trackId, elementId } = pair.fov;
			const track = findTrackInSceneTracks({ tracks: scene.tracks, trackId });
			const element = track?.elements.find(({ id }) => id === elementId);
			if (
				!element ||
				!("params" in element) ||
				!element.params ||
				typeof element.params !== "object"
			)
				continue;
			const mode = element.params["panorama.mode"] ?? "little-planet";
			if (mode !== "little-planet") continue;

			const hasFovKeys = hasKeyframesForPath({
				animations: element.animations,
				propertyPath: "panorama.fov",
			});
			const hasDistortionKeys = hasKeyframesForPath({
				animations: element.animations,
				propertyPath: "panorama.distortion",
			});
			if (hasFovKeys === hasDistortionKeys) continue;

			const keyedPath = hasFovKeys ? "panorama.fov" : "panorama.distortion";
			const unkeyedPath = hasFovKeys ? "panorama.distortion" : "panorama.fov";
			const unkeyedIntent = hasFovKeys ? pair.distortion : pair.fov;
			if (
				"movements" in element &&
				element.movements?.some(
					(range) =>
						Object.hasOwn(range.channels, keyedPath) ||
						Object.hasOwn(range.channels, unkeyedPath),
				)
			)
				continue;

			const localTime = Math.round(
				unkeyedIntent.capturedTime - element.startTime,
			);
			if (
				!Number.isSafeInteger(localTime) ||
				localTime < 0 ||
				localTime > element.duration
			)
				continue;

			const anchorKeys = getElementKeyframes({
				animations: element.animations,
				element,
			}).filter((kf) => kf.propertyPath === keyedPath);
			const defaultBase =
				unkeyedPath === "panorama.fov" ? 142.39687295379153 : 0.6;
			const rawBase = element.params[unkeyedPath];
			const baseValue =
				typeof rawBase === "number" && Number.isFinite(rawBase)
					? rawBase
					: defaultBase;

			const expanded: AnimationIntent[] = anchorKeys
				.filter((kf) => kf.time !== localTime)
				.map((kf) => ({
					kind: "animation" as const,
					action: "upsert" as const,
					trackId,
					elementId,
					propertyPath: unkeyedPath,
					time: kf.time,
					value: baseValue,
					keyframeId: generateUUID(),
					...(kf.interpolation ? { interpolation: kf.interpolation } : {}),
					precision: "continuous" as const,
				}));
			expanded.push({
				kind: "animation" as const,
				action: "upsert" as const,
				trackId,
				elementId,
				propertyPath: unkeyedPath,
				time: localTime,
				value: unkeyedIntent.value,
				keyframeId: unkeyedIntent.keyframeId ?? generateUUID(),
				precision: "continuous" as const,
			});
			replacements.set(unkeyedIntent, expanded);
		}

		if (replacements.size === 0) return [...intents];
		return intents.flatMap((intent) => replacements.get(intent) ?? [intent]);
	}

	async editAnimationIntents({
		edits,
		pushHistory = true,
		selectKeyframes,
	}: {
		edits: readonly AnimationIntent[];
		pushHistory?: boolean;
		selectKeyframes?: EditorSelectionSnapshot["selectedKeyframes"];
	}): Promise<void> {
		if (edits.length === 0) return;
		const expectedSelection = this.editor.selection.getSnapshot();
		const requestedSelection = structuredClone(
			selectKeyframes ?? expectedSelection.selectedKeyframes,
		);
		const requested = edits.map((intent): AnimationIntent => {
			if (
				intent.kind === "animation" &&
				(intent.action === "upsert" || intent.action === "property-value") &&
				!intent.keyframeId
			)
				return { ...intent, keyframeId: generateUUID() };
			if (
				intent.kind === "retime" &&
				intent.action === "upsert-point" &&
				!intent.keyframeId
			)
				return { ...intent, keyframeId: generateUUID() };
			if (intent.kind === "animation" && intent.action === "paste")
				return {
					...intent,
					items: intent.items.map((item) => ({
						...item,
						keyframeId: item.keyframeId ?? generateUUID(),
					})),
				};
			return structuredClone(intent);
		});
		await this.runEffectMutation(undefined, async (scene, adapter) => {
			const expanded = this.expandCoupledPanoramaLensIntents(scene, requested);
			const operations = expanded.map((intent) =>
				this.buildAnimationIntentOperation(scene, intent),
			);
			const command: TimelineEditCommand = {
				kind: "timeline.batch",
				commandId: `ui-animation-${generateUUID()}`,
				expectedRevision: adapter.describeRevision(),
				sceneId: scene.id,
				...(pushHistory ? {} : { recordHistory: false }),
				payload: {
					payloadVersion: 1,
					operations,
					ripplePolicy: this.editor.command.isRippleEnabled ? "close" : "leave",
				},
			};
			await this.commitContributionCommand(
				scene,
				adapter,
				command,
				undefined,
				this.animationSelectionPublication(
					expectedSelection,
					requestedSelection,
				),
			);
		});
	}

	async upsertKeyframes({
		keyframes,
	}: {
		keyframes: Array<{
			trackId: string;
			elementId: string;
			propertyPath: AnimationPath;
			time: MediaTime;
			value: ParamValue;
			interpolation?: AnimationInterpolation;
			keyframeId?: string;
		}>;
	}): Promise<void> {
		await this.editAnimationIntents({
			edits: keyframes.map(
				({
					trackId,
					elementId,
					propertyPath,
					time,
					value,
					interpolation,
					keyframeId,
				}) => {
					const id = keyframeId ?? generateUUID();
					return propertyPath === RETIME_SPEED_PATH
						? {
								kind: "retime" as const,
								trackId,
								elementId,
								action: "upsert-point" as const,
								time: Number(time),
								value: Number(value),
								keyframeId: id,
								...(interpolation ? { interpolation } : {}),
							}
						: {
								kind: "animation" as const,
								trackId,
								elementId,
								action: "upsert" as const,
								propertyPath,
								time: Number(time),
								value,
								keyframeId: id,
								...(interpolation ? { interpolation } : {}),
							};
				},
			),
		});
	}

	async removeKeyframes({
		keyframes,
	}: {
		keyframes: Array<{
			trackId: string;
			elementId: string;
			propertyPath: AnimationPath;
			keyframeId: string;
		}>;
	}): Promise<void> {
		if (keyframes.length === 0) return;
		const playheadTime = this.editor.playback.getCurrentTime();
		const grouped = new Map<string, typeof keyframes>();
		for (const keyframe of keyframes) {
			const key = `${keyframe.trackId}\u0000${keyframe.elementId}\u0000${keyframe.propertyPath}`;
			const group = grouped.get(key) ?? [];
			group.push(keyframe);
			grouped.set(key, group);
		}
		const edits: AnimationIntent[] = [];
		for (const group of grouped.values()) {
			const { trackId, elementId, propertyPath } = group[0];
			const element = this.getElementByRef({ trackId, elementId });
			const sampleTime = element
				? Number(
						getElementLocalTime({
							timelineTime: playheadTime,
							elementStartTime: element.startTime,
							elementDuration: element.duration,
						}),
					)
				: Number(playheadTime);
			const keyframeIds = group.map(({ keyframeId }) => keyframeId);
			edits.push(
				propertyPath === RETIME_SPEED_PATH
					? {
							kind: "retime",
							trackId,
							elementId,
							action: "remove-points",
							keyframeIds,
							sampleTime,
						}
					: {
							kind: "animation",
							trackId,
							elementId,
							action: "remove-keys",
							propertyPath,
							keyframeIds,
							sampleTime,
							emptyChannelPolicy: "sample-base",
						},
			);
		}
		await this.editAnimationIntents({ edits });
	}

	async retimeKeyframe({
		trackId,
		elementId,
		propertyPath,
		keyframeId,
		time,
	}: {
		trackId: string;
		elementId: string;
		propertyPath: AnimationPath;
		keyframeId: string;
		time: MediaTime;
	}): Promise<void> {
		await this.editAnimationIntents({
			edits: [
				propertyPath === RETIME_SPEED_PATH
					? {
							kind: "retime",
							trackId,
							elementId,
							action: "move-points",
							moves: [{ keyframeId, time: Number(time) }],
						}
					: {
							kind: "animation",
							trackId,
							elementId,
							action: "move-keys",
							propertyPath,
							moves: [{ keyframeId, time: Number(time) }],
						},
			],
		});
	}

	async updateKeyframeCurves({
		keyframes,
	}: {
		keyframes: Array<{
			trackId: string;
			elementId: string;
			propertyPath: AnimationPath;
			componentKey: string;
			keyframeId: string;
			patch: ScalarCurveKeyframePatch;
			handleTimeDomain?: "source" | "clip";
		}>;
	}): Promise<void> {
		await this.editAnimationIntents({
			edits: keyframes.map(
				({
					trackId,
					elementId,
					propertyPath,
					componentKey,
					keyframeId,
					patch,
					handleTimeDomain,
				}) =>
					propertyPath === RETIME_SPEED_PATH
						? {
								kind: "retime" as const,
								trackId,
								elementId,
								action: "curve" as const,
								keyframeId,
								patch,
								handleTimeDomain: handleTimeDomain ?? "source",
							}
						: {
								kind: "animation" as const,
								trackId,
								elementId,
								action: "curve" as const,
								propertyPath,
								componentKey,
								keyframeId,
								patch,
							},
			),
		});
	}

	async upsertEffectParamKeyframe({
		trackId,
		elementId,
		effectId,
		paramKey,
		time,
		value,
		interpolation,
		keyframeId,
	}: {
		trackId: string;
		elementId: string;
		effectId: string;
		paramKey: string;
		time: MediaTime;
		value: number;
		interpolation?: "linear" | "hold";
		keyframeId?: string;
	}): Promise<void> {
		await this.editAnimationIntents({
			edits: [
				{
					kind: "animation",
					trackId,
					elementId,
					action: "upsert",
					propertyPath: `effects.${effectId}.params.${paramKey}`,
					time: Number(time),
					value,
					keyframeId: keyframeId ?? generateUUID(),
					...(interpolation ? { interpolation } : {}),
				},
			],
		});
	}

	async removeEffectParamKeyframe({
		trackId,
		elementId,
		effectId,
		paramKey,
		keyframeId,
	}: {
		trackId: string;
		elementId: string;
		effectId: string;
		paramKey: string;
		keyframeId: string;
	}): Promise<void> {
		const element = this.getElementByRef({ trackId, elementId });
		const sampleTime = element
			? Number(
					getElementLocalTime({
						timelineTime: this.editor.playback.getCurrentTime(),
						elementStartTime: element.startTime,
						elementDuration: element.duration,
					}),
				)
			: Number(this.editor.playback.getCurrentTime());
		await this.editAnimationIntents({
			edits: [
				{
					kind: "animation",
					trackId,
					elementId,
					action: "remove-keys",
					propertyPath: `effects.${effectId}.params.${paramKey}`,
					keyframeIds: [keyframeId],
					sampleTime,
					emptyChannelPolicy: "keep-base",
				},
			],
		});
	}

	getPanoramaPreviewOverride({
		elementId,
	}: {
		elementId: string;
	}): PanoramaPreviewOverride | null {
		return this.panoramaPreviewOverrides.get(elementId) ?? null;
	}

	getPanoramaPreviewOverrides(): ReadonlyMap<string, PanoramaPreviewOverride> {
		return this.panoramaPreviewOverrides;
	}

	private inspection?: { elementId: string; mode: string };

	holdPanoramaInspection(elementId: string, mode: string) {
		const request = { elementId, mode };
		this.inspection = request;
		this.notify({ panoramaPreviewOnly: true });
		return () => {
			if (this.inspection !== request) return;
			this.inspection = undefined;
			this.notify({ panoramaPreviewOnly: true });
		};
	}

	// Deliberately separate from camera overrides used by other consumers.
	getWorkerPanoramaPreviewOverrides(): ReadonlyMap<
		string,
		PanoramaPreviewOverride & { inspection?: string }
	> {
		if (!this.inspection) return this.panoramaPreviewOverrides;
		const { elementId, mode } = this.inspection;
		const map = new Map<
			string,
			PanoramaPreviewOverride & { inspection?: string }
		>(this.panoramaPreviewOverrides);
		map.set(elementId, { ...map.get(elementId), inspection: mode });
		return map;
	}

	setPanoramaPreviewOverride({
		elementId,
		updates,
	}: {
		elementId: string;
		updates: PanoramaPreviewOverride;
	}): void {
		const current = this.panoramaPreviewOverrides.get(elementId);
		if (
			Object.entries(updates).every(([axis, value]) =>
				Object.is(current?.[axis as keyof PanoramaPreviewOverride], value),
			)
		) {
			return;
		}
		this.panoramaPreviewOverrides.set(elementId, { ...current, ...updates });
		this.notify({ panoramaPreviewOnly: true });
	}

	clearPanoramaPreviewOverride({
		elementId,
		axes,
	}: {
		elementId: string;
		axes?: readonly (keyof PanoramaPreviewOverride)[];
	}): void {
		if (!axes || axes.length === 0) {
			if (!this.panoramaPreviewOverrides.delete(elementId)) return;
			this.notify({ panoramaPreviewOnly: true });
			return;
		}

		const current = this.panoramaPreviewOverrides.get(elementId);
		if (!current) return;

		let changed = false;
		const next: PanoramaPreviewOverride = { ...current };
		for (const axis of axes) {
			if (axis in next) {
				delete next[axis];
				changed = true;
			}
		}

		if (!changed) return;

		if (Object.keys(next).length === 0) {
			this.panoramaPreviewOverrides.delete(elementId);
		} else {
			this.panoramaPreviewOverrides.set(elementId, next);
		}
		this.notify({ panoramaPreviewOnly: true });
	}

	clearPanoramaPosePreview({ elementId }: { elementId: string }): void {
		// Pose gestures own pan/tilt/roll only; a concurrent wheel gesture may
		// still be previewing FOV and must survive until its own commit.
		this.clearPanoramaPreviewOverride({
			elementId,
			axes: ["pan", "tilt", "roll"],
		});
	}

	clearAllPanoramaPreviewOverrides(): void {
		if (this.panoramaPreviewOverrides.size === 0 && !this.inspection) return;
		this.inspection = undefined;
		this.panoramaPreviewOverrides.clear();
		this.notify({ panoramaPreviewOnly: true });
	}

	/**
	 * Validates one pose against the adapter's fresh document snapshot and
	 * builds the complete Session batch. This is the single authoritative
	 * classification: callers hand an envelope command to the adapter and this
	 * runs from `binding.prepare` immediately before `session.executeEdit`, so
	 * neither queue wait can produce a stale or falsely settled write.
	 */
	private evaluatePanoramaViewCommit({
		scene,
		adapter,
		projectId,
		trackId,
		elementId,
		localTimeNumber,
		values,
	}: {
		scene: TScene;
		adapter: HeadlessProjectAdapter;
		projectId: string | undefined;
		trackId: string;
		elementId: string;
		localTimeNumber: number;
		values: PanoramaRotationValues;
	}): PanoramaCommitEvaluation {
		if (
			projectId === undefined ||
			this.editor.project.getActiveOrNull()?.metadata.id !== projectId ||
			this.editor.scenes.getHeadlessAdapter() !== adapter ||
			this.editor.scenes.getActiveSceneOrNull()?.id !== scene.id
		) {
			return {
				ready: false,
				result: {
					status: "blocked",
					reason: "invalid-target",
					message:
						"Panorama commit Session, project, or scene changed before dispatch",
				},
			};
		}

		const track = findTrackInSceneTracks({
			tracks: scene.tracks,
			trackId,
		});
		const element = track?.elements.find(({ id }) => id === elementId);
		if (!track || !element || element.type !== "video") {
			return {
				ready: false,
				result: {
					status: "blocked",
					reason: "invalid-target",
					message: `Element '${elementId}' on track '${trackId}' is not an available video element`,
				},
			};
		}

		const selected = this.editor.selection.getSelectedElements();
		if (
			selected.length !== 1 ||
			selected[0].elementId !== elementId ||
			selected[0].trackId !== trackId
		) {
			return {
				ready: false,
				result: {
					status: "blocked",
					reason: "invalid-target",
					message: `Element '${elementId}' on track '${trackId}' is not the single active selection`,
				},
			};
		}

		if (this.editor.playback.getIsPlaying()) {
			return {
				ready: false,
				result: {
					status: "blocked",
					reason: "invalid-time",
					message: "Cannot commit panorama view during playback",
				},
			};
		}

		const startTime = Number(element.startTime);
		const duration = Number(element.duration);
		const playheadTime = Number(this.editor.playback.getCurrentTime());
		if (localTimeNumber < 0 || localTimeNumber > duration) {
			return {
				ready: false,
				result: {
					status: "blocked",
					reason: "invalid-time",
					message: `localTime ${localTimeNumber} is outside element bounds [0, ${duration}]`,
				},
			};
		}
		if (playheadTime < startTime || playheadTime > startTime + duration) {
			return {
				ready: false,
				result: {
					status: "blocked",
					reason: "invalid-time",
					message: `Playhead ${playheadTime} is outside element span [${startTime}, ${startTime + duration}]`,
				},
			};
		}
		const expectedLocalTime = playheadTime - startTime;
		if (
			Math.abs(expectedLocalTime - localTimeNumber) >
			PANORAMA_COMMIT_TIME_TOLERANCE
		) {
			return {
				ready: false,
				result: {
					status: "blocked",
					reason: "invalid-time",
					message: `Playhead time does not match commit localTime (expected ${expectedLocalTime}, got ${localTimeNumber})`,
				},
			};
		}

		const movements = "movements" in element ? element.movements : undefined;
		const changedAxes = PANORAMA_ROTATION_AXES.filter((axis) => {
			const propertyPath = `panorama.${axis}`;
			const paramValue = element.params?.[propertyPath];
			const evaluated = resolveMovementParam({
				movements,
				animations: element.animations,
				propertyPath,
				localTime: localTimeNumber,
				fallbackValue: typeof paramValue === "number" ? paramValue : 0,
			});
			return Math.abs(values[axis] - evaluated) > PANORAMA_AXIS_EPSILON;
		});
		if (changedAxes.length === 0) {
			return { ready: false, result: { status: "noop", reason: "no-change" } };
		}

		const movementAxes = changedAxes.filter((axis) =>
			movements?.some((movement) =>
				Object.hasOwn(movement.channels ?? {}, `panorama.${axis}`),
			),
		);
		if (movementAxes.length > 0) {
			return {
				ready: false,
				result: {
					status: "blocked",
					reason: "movement",
					message: `Axes '${movementAxes.join(", ")}' are controlled by movement`,
				},
			};
		}

		const keyframedAxes = changedAxes.filter((axis) =>
			hasKeyframesForPath({
				animations: element.animations,
				propertyPath: `panorama.${axis}`,
			}),
		);
		const staticAxes = changedAxes.filter(
			(axis) => !keyframedAxes.includes(axis),
		);
		const capturedTime = Math.round(startTime + localTimeNumber);
		const localTimeTick = Math.max(
			0,
			Math.min(Math.round(localTimeNumber), duration),
		);
		const operations: TimelineBatchOperation[] = [];

		for (const axis of staticAxes) {
			operations.push(
				this.buildAnimationIntentOperation(scene, {
					kind: "animation",
					trackId,
					elementId,
					action: "property-value",
					propertyPath: `panorama.${axis}`,
					capturedTime,
					value: values[axis],
					keyframeId: generateUUID(),
					precision: "continuous",
				}),
			);
		}
		for (const axis of keyframedAxes) {
			const propertyPath = `panorama.${axis}`;
			const existingKeyframe = getKeyframeAtTime({
				animations: element.animations,
				propertyPath,
				time: localTimeNumber,
			});
			operations.push(
				this.buildAnimationIntentOperation(scene, {
					kind: "animation",
					trackId,
					elementId,
					action: "upsert",
					propertyPath,
					time: localTimeTick,
					value: values[axis],
					keyframeId: existingKeyframe?.id ?? generateUUID(),
					...(existingKeyframe?.interpolation
						? { interpolation: existingKeyframe.interpolation }
						: {}),
					precision: "continuous",
				}),
			);
		}

		const command: TimelineEditCommand = {
			kind: "timeline.batch",
			commandId: `ui-panorama-${generateUUID()}`,
			expectedRevision: adapter.describeRevision(),
			sceneId: scene.id,
			payload: {
				payloadVersion: 1,
				operations,
				ripplePolicy: "leave",
			},
		};
		return { ready: true, command, changedAxes, keyframedAxes, staticAxes };
	}

	/**
	 * Commits one complete panorama pose as a single Session batch.
	 *
	 * The gesture captures an immutable target/time/pose copy. The mutation
	 * queue establishes session ordering only; the authoritative
	 * classification runs inside the adapter's dispatch boundary against the
	 * snapshot used for the actual edit. Everything that can change while the
	 * gesture waits (selection, playback, playhead, element span, movements,
	 * project/scene/session identity, changed axes, static-vs-keyed) is judged
	 * there once. A stale gesture is discarded as a whole: no partial axis
	 * write, no base-value fallback, no history entry.
	 */
	async commitPanoramaView({
		trackId,
		elementId,
		localTime,
		values,
	}: CommitPanoramaViewParams): Promise<CommitPanoramaViewResult> {
		if (!trackId || !elementId) {
			return {
				status: "blocked",
				reason: "invalid-target",
				message: "trackId and elementId are required",
			};
		}
		if (
			!values ||
			typeof values !== "object" ||
			!Number.isFinite(values.pan) ||
			!Number.isFinite(values.tilt) ||
			!Number.isFinite(values.roll)
		) {
			return {
				status: "blocked",
				reason: "invalid-values",
				message: "pan, tilt, and roll must be finite numbers",
			};
		}
		const localTimeNumber = Number(localTime);
		if (!Number.isFinite(localTimeNumber)) {
			return {
				status: "blocked",
				reason: "invalid-time",
				message: "localTime must be a finite number",
			};
		}
		const requestedValues: PanoramaRotationValues = {
			pan: values.pan,
			tilt: values.tilt,
			roll: values.roll,
		};
		const projectId = this.editor.project.getActiveOrNull()?.metadata.id;
		if (this.committingPanoramaElements.has(elementId)) {
			return {
				status: "blocked",
				reason: "invalid-target",
				message: `A panorama commit is already in progress for element '${elementId}'`,
			};
		}

		let prepareFailure: CommitPanoramaViewResult | undefined;
		this.committingPanoramaElements.add(elementId);
		try {
			return await this.runEffectMutation<CommitPanoramaViewResult>(
				{
					status: "blocked",
					reason: "invalid-target",
					message: "Panorama commit requires an active headless Session",
				},
				async (scene, adapter) => {
					// Envelope only: binding.prepare always replaces this with the
					// authoritative snapshot-built command before parse/execute.
					const envelope: TimelineEditCommand = {
						kind: "timeline.batch",
						commandId: `ui-panorama-${generateUUID()}`,
						expectedRevision: adapter.describeRevision(),
						sceneId: scene.id,
						payload: {
							payloadVersion: 1,
							operations: [],
							ripplePolicy: "leave",
						},
					};
					let prepared:
						| Extract<PanoramaCommitEvaluation, { ready: true }>
						| undefined;

					const applied = await this.commitContributionCommand(
						scene,
						adapter,
						envelope,
						(_pending, document) => {
							let liveScene: TScene;
							try {
								liveScene = documentScene(document, scene.id);
							} catch {
								prepareFailure = {
									status: "blocked",
									reason: "invalid-target",
									message: "Panorama commit scene is no longer available",
								};
								throw new Error("Panorama commit scene is no longer available");
							}
							const evaluation = this.evaluatePanoramaViewCommit({
								scene: liveScene,
								adapter,
								projectId,
								trackId,
								elementId,
								localTimeNumber,
								values: requestedValues,
							});
							if (!evaluation.ready) {
								prepareFailure = evaluation.result;
								throw new Error(
									"Panorama commit classification failed before Session dispatch",
								);
							}
							prepared = evaluation;
							return evaluation.command;
						},
					);
					if (!applied) {
						return (
							prepareFailure ?? {
								status: "blocked",
								reason: "invalid-target",
								message: "Panorama commit target changed before dispatch",
							}
						);
					}
					if (!prepared) {
						return {
							status: "blocked",
							reason: "execution-error",
							message: "Panorama commit was not prepared before dispatch",
						};
					}
					return {
						status: "committed",
						changedAxes: prepared.changedAxes,
						keyframedAxes: prepared.keyframedAxes,
						staticAxes: prepared.staticAxes,
					};
				},
			);
		} catch (error) {
			return (
				prepareFailure ?? {
					status: "blocked",
					reason: "execution-error",
					message: error instanceof Error ? error.message : String(error),
				}
			);
		} finally {
			this.committingPanoramaElements.delete(elementId);
		}
	}

	isPreviewActive(): boolean {
		return (
			this.previewOverlay.size > 0 ||
			[...this.effectPreviewOverlay.values()].some((patch) =>
				this.isCurrentEffectPreview(patch),
			) ||
			[...this.animationPreviewOverlay.values()].some((patch) =>
				this.isCurrentAnimationPreview(patch),
			)
		);
	}

	private isCurrentEffectPreview(patch: PreviewElementPatch): boolean {
		const origin = this.effectPreviewOrigins.get(patch);
		return (
			origin !== undefined &&
			origin.adapter === this.editor.scenes.getHeadlessAdapter() &&
			origin.sceneId === this.editor.scenes.getActiveSceneOrNull()?.id
		);
	}
	private isCurrentAnimationPreview(patch: PreviewElementPatch): boolean {
		const origin = this.animationPreviewOrigins.get(patch);
		return (
			origin !== undefined &&
			origin.adapter === this.editor.scenes.getHeadlessAdapter() &&
			origin.sceneId === this.editor.scenes.getActiveSceneOrNull()?.id
		);
	}

	/** Live (uncommitted) element patches for the Worker preview path.
	 * The Worker renders from the committed session snapshot; gesture
	 * previews (mask/transform/param drags, live text edits) exist only
	 * in the main-thread overlay and must be forwarded per render. */
	getPreviewElementPatches(): PreviewElementPatch[] {
		const patches = new Map<string, PreviewElementPatch>();
		const append = (patch: PreviewElementPatch) => {
			const key = `${patch.trackId ?? ""}\u0000${patch.elementId}`;
			const previous = patches.get(key);
			if (!previous) {
				patches.set(key, patch);
				return;
			}
			const combined = {
				...patch,
				patch: {
					...previous.patch,
					...patch.patch,
				} as Partial<TimelineElement>,
			};
			const effectOrigin = this.effectPreviewOrigins.get(patch);
			if (effectOrigin) this.effectPreviewOrigins.set(combined, effectOrigin);
			const animationOrigin = this.animationPreviewOrigins.get(patch);
			if (animationOrigin)
				this.animationPreviewOrigins.set(combined, animationOrigin);
			patches.set(key, combined);
		};
		for (const patch of this.committingElementPatches) {
			if (
				patch.trackId === undefined ||
				this.isCurrentEffectPreview(patch) ||
				this.isCurrentAnimationPreview(patch)
			)
				append(patch);
		}
		for (const [elementId, patch] of this.previewOverlay)
			append({ elementId, patch });
		for (const [, patch] of this.effectPreviewOverlay) {
			if (this.isCurrentEffectPreview(patch)) append(patch);
		}
		for (const [, patch] of this.animationPreviewOverlay) {
			if (!patch.trackId || !this.isCurrentAnimationPreview(patch)) continue;
			patches.set(`${patch.trackId}\u0000${patch.elementId}`, patch);
		}
		return [...patches.values()];
	}

	getPreviewTextOverrides(): { elementId: string; content: string }[] {
		const overrides = new Map(
			this.committingTextOverrides.map((item) => [
				item.elementId,
				item.content,
			]),
		);
		for (const [elementId, update] of this.previewOverlay) {
			if (update.type !== undefined && update.type !== "text") continue;
			const content = update.params?.content;
			if (typeof content === "string") overrides.set(elementId, content);
		}
		return [...overrides].map(([elementId, content]) => ({
			elementId,
			content,
		}));
	}

	previewAnimationIntents({
		updates,
		intents,
	}: {
		updates: readonly {
			trackId: string;
			elementId: string;
			updates: Partial<TimelineElement>;
		}[];
		intents: readonly PreviewAnimationIntent[];
	}): void {
		const adapter = this.editor.scenes.getHeadlessAdapter();
		const activeScene = this.editor.scenes.getActiveSceneOrNull();
		const sceneId = activeScene?.id;
		for (const [key, patch] of this.animationPreviewOverlay) {
			if (!this.isCurrentAnimationPreview(patch)) {
				this.animationPreviewOverlay.delete(key);
				this.animationPreviewBases.delete(key);
			}
		}
		for (const [key] of this.animationPreviewBases)
			if (!key.startsWith(`${sceneId ?? ""}\u0000`))
				this.animationPreviewBases.delete(key);
		if (!adapter || !activeScene || !sceneId) return;
		for (const rawIntent of intents) {
			if (!rawIntent.gestureToken)
				throw new Error(
					"Animation preview intents require a stable gestureToken",
				);
			const intent: PreviewAnimationIntent =
				rawIntent.kind === "animation" &&
				(rawIntent.action === "upsert" || rawIntent.action === "property-value")
					? { ...rawIntent, keyframeId: rawIntent.keyframeId ?? generateUUID() }
					: rawIntent.kind === "retime" && rawIntent.action === "upsert-point"
						? {
								...rawIntent,
								keyframeId: rawIntent.keyframeId ?? generateUUID(),
							}
						: rawIntent.kind === "animation" && rawIntent.action === "paste"
							? {
									...rawIntent,
									items: rawIntent.items.map((item) => ({
										...item,
										keyframeId: item.keyframeId ?? generateUUID(),
									})),
								}
							: rawIntent;
			const key = `${sceneId}\u0000${intent.trackId}\u0000${intent.elementId}\u0000${intent.gestureToken}`;
			const entry = this.animationPreviewIntents.get(key);
			if (entry && (entry.adapter !== adapter || entry.sceneId !== sceneId))
				this.animationPreviewIntents.delete(key);
			const current = this.animationPreviewIntents.get(key);
			const identity = `${intent.kind}\u0000${intent.action}\u0000${"propertyPath" in intent ? intent.propertyPath : ""}\u0000${intent.action === "curve" && "keyframeId" in intent ? intent.keyframeId : ""}`;
			const previous = current?.intents.find(
				(candidate) =>
					`${candidate.kind}\u0000${candidate.action}\u0000${"propertyPath" in candidate ? candidate.propertyPath : ""}\u0000${candidate.action === "curve" && "keyframeId" in candidate ? candidate.keyframeId : ""}` ===
					identity,
			);
			const stable = previous
				? {
						...intent,
						...("keyframeId" in previous
							? { keyframeId: previous.keyframeId }
							: {}),
						...("capturedTime" in previous
							? { capturedTime: previous.capturedTime }
							: {}),
						...("sourceTime" in previous
							? { sourceTime: previous.sourceTime }
							: {}),
						...(previous.kind === "retime" && previous.action === "upsert-point"
							? { time: previous.time }
							: {}),
					}
				: intent;
			const retained =
				current?.intents.filter(
					(candidate) =>
						`${candidate.kind}\u0000${candidate.action}\u0000${"propertyPath" in candidate ? candidate.propertyPath : ""}\u0000${candidate.action === "curve" && "keyframeId" in candidate ? candidate.keyframeId : ""}` !==
						identity,
				) ?? [];
			this.animationPreviewIntents.set(key, {
				adapter,
				sceneId,
				token: intent.gestureToken,
				selectionBefore:
					current?.selectionBefore ??
					structuredClone(this.editor.selection.getSnapshot()),
				intents: [...retained, structuredClone(stable)],
			});
		}
		for (const { trackId, elementId, updates: patch } of updates) {
			const gestureToken = intents.find(
				(intent) =>
					intent.trackId === trackId && intent.elementId === elementId,
			)?.gestureToken;
			if (!gestureToken)
				throw new Error(
					"Animation preview update requires a matching semantic intent",
				);
			const overlayKey = `${sceneId}\u0000${trackId}\u0000${elementId}\u0000${gestureToken}`;
			const previous = this.animationPreviewOverlay.get(overlayKey);
			if (!this.animationPreviewBases.has(overlayKey)) {
				const track = findTrackInSceneTracks({
					tracks: activeScene.tracks,
					trackId,
				});
				const element = track?.elements.find(
					(candidate) => candidate.id === elementId,
				);
				if (!element)
					throw new Error("Animation preview target is unavailable");
				this.animationPreviewBases.set(
					overlayKey,
					structuredClone(element.params),
				);
			}
			// Preview patches are deltas: a per-field control may send only its
			// own param. Merge those params over the gesture's canonical
			// baseline instead of replacing the map, otherwise a FOV preview
			// would resurrect stale pan/tilt/roll values captured in a React
			// render and the overlay would shadow later canonical commits.
			const mergedParams =
				patch.params === undefined
					? undefined
					: {
							...(this.animationPreviewBases.get(overlayKey) ?? {}),
							...previous?.patch.params,
							...structuredClone(patch.params),
						};
			const next: PreviewElementPatch = {
				trackId,
				elementId,
				gestureToken,
				patch: {
					...previous?.patch,
					...structuredClone(patch),
					...(mergedParams === undefined ? {} : { params: mergedParams }),
				} as Partial<TimelineElement>,
			};
			this.animationPreviewOrigins.set(next, { adapter, sceneId });
			this.animationPreviewOverlay.set(overlayKey, next);
		}
		this.notify();
	}
	previewElements({
		updates,
	}: {
		updates: readonly {
			trackId: string;
			elementId: string;
			updates: Partial<TimelineElement>;
		}[];
	}): void {
		for (const [key, patch] of this.effectPreviewOverlay) {
			if (!this.isCurrentEffectPreview(patch)) {
				this.effectPreviewOverlay.delete(key);
				this.previewTracksSnapshot = null;
			}
		}
		let changedOverlayCount = 0;
		for (const { trackId, elementId, updates: elementUpdates } of updates) {
			const key = `${trackId}\u0000${elementId}`;
			const hasQualifiedField =
				"effects" in elementUpdates ||
				"masks" in elementUpdates ||
				"hidden" in elementUpdates ||
				"isSourceAudioEnabled" in elementUpdates;
			const followsQualifiedPreview =
				isParameterOnlyUpdate({ trackId, elementId, patch: elementUpdates }) &&
				(this.effectPreviewOverlay.has(key) ||
					this.committingElementPatches.some(
						(patch) =>
							patch.trackId === trackId &&
							patch.elementId === elementId &&
							this.isCurrentEffectPreview(patch),
					));
			if (
				(hasQualifiedField || followsQualifiedPreview) &&
				Object.keys(elementUpdates).every((field) =>
					supportedPreviewFields.has(field),
				)
			) {
				const existingEntry = this.effectPreviewOverlay.get(key);
				const existing = existingEntry?.patch;
				if (
					Object.entries(elementUpdates).some(
						([field, value]) =>
							!Object.is(existing?.[field as keyof TimelineElement], value),
					)
				) {
					const patch = {
						trackId,
						elementId,
						patch: {
							...existing,
							...elementUpdates,
						} as Partial<TimelineElement>,
					};
					const intents =
						existingEntry && this.maskPreviewIntents.get(existingEntry);
					if (intents && !("masks" in elementUpdates))
						this.maskPreviewIntents.set(patch, intents);
					this.effectPreviewOrigins.set(patch, {
						adapter: this.editor.scenes.getHeadlessAdapter(),
						sceneId: this.editor.scenes.getActiveSceneOrNull()?.id,
					});
					this.effectPreviewOverlay.set(key, patch);
					changedOverlayCount += 1;
				}
				continue;
			}
			if (
				("effects" in elementUpdates || "masks" in elementUpdates) &&
				this.effectPreviewOverlay.delete(key)
			)
				changedOverlayCount += 1;
			const existingOverlay = this.previewOverlay.get(elementId);
			const changed = Object.entries(elementUpdates).some(([key, value]) => {
				return !Object.is(
					existingOverlay?.[key as keyof TimelineElement],
					value,
				);
			});
			if (changed) {
				changedOverlayCount += 1;
				const mergedOverlay = {
					...existingOverlay,
					...elementUpdates,
				} as Partial<TimelineElement>;
				this.previewOverlay.set(elementId, mergedOverlay);
			}
		}
		const committedTracks = this.editor.scenes.getActiveSceneOrNull()?.tracks;
		if (!committedTracks) {
			return;
		}
		if (changedOverlayCount === 0) {
			return;
		}
		this.notify();
	}
	private async commitPreviewAnimationIntents(): Promise<void> {
		const adapter = this.editor.scenes.getHeadlessAdapter();
		const scene = this.editor.scenes.getActiveSceneOrNull();
		if (!adapter || !scene) return;
		const expectedSelection = this.editor.selection.getSnapshot();
		const entries = [...this.animationPreviewIntents.entries()].filter(
			([, entry]) => entry.adapter === adapter && entry.sceneId === scene.id,
		);
		if (entries.length === 0) return;
		const previousSelection = entries[0][1].selectionBefore;
		const semanticIntents = entries.flatMap(([, entry]) => entry.intents);
		const overlayEntries = [...this.animationPreviewOverlay.entries()].filter(
			([, patch]) => this.isCurrentAnimationPreview(patch),
		);
		const elementPatches = overlayEntries.map(([, patch]) => {
			const copy = structuredClone(patch);
			const origin = this.animationPreviewOrigins.get(patch);
			if (origin) this.animationPreviewOrigins.set(copy, origin);
			return copy;
		});
		for (const [key] of entries) this.animationPreviewIntents.delete(key);
		for (const [key] of overlayEntries)
			this.animationPreviewOverlay.delete(key);
		const pending = Symbol("animation-preview-commit");
		this.pendingPreviewCommits.set(pending, {
			elementPatches,
			textOverrides: [],
		});
		this.refreshCommittingPreviews();
		this.notify();
		try {
			const operations = semanticIntents.map((intent) =>
				this.buildAnimationIntentOperation(scene, intent),
			);
			const parameterUpdates: ParameterElementUpdate[] = [];
			for (const [overlayKey, sourcePatch] of overlayEntries) {
				const patch = sourcePatch.patch;
				if (!patch.params || !sourcePatch.trackId) continue;
				const baseline = this.animationPreviewBases.get(overlayKey) ?? {};
				const owned = new Set<string>();
				for (const intent of semanticIntents) {
					if (
						intent.kind !== "animation" ||
						!("propertyPath" in intent) ||
						intent.trackId !== sourcePatch.trackId ||
						intent.elementId !== sourcePatch.elementId
					)
						continue;
					const track = findTrackInSceneTracks({
						tracks: scene.tracks,
						trackId: intent.trackId,
					});
					const targetElement = track?.elements.find(
						({ id }) => id === intent.elementId,
					);
					const descriptor =
						targetElement &&
						buildAnimationDescriptor({
							element: targetElement,
							propertyPath: intent.propertyPath,
						});
					if (
						descriptor &&
						(descriptor.target.kind === "element-param" ||
							descriptor.target.kind === "graphic-param")
					)
						owned.add(descriptor.target.paramKey);
				}
				const residualParams = Object.fromEntries(
					Object.entries(patch.params).filter(
						([key, value]) =>
							!owned.has(key) && !Object.is(value, baseline[key]),
					),
				);
				if (Object.keys(residualParams).length > 0)
					parameterUpdates.push({
						trackId: sourcePatch.trackId,
						elementId: sourcePatch.elementId,
						patch: { params: residualParams },
					});
			}
			operations.push(
				...buildParameterOperations(scene.tracks, parameterUpdates).map(
					(operation) => ({
						...operation,
						payload: { ...operation.payload, mode: "merge" },
					}),
				),
			);
			if (operations.length === 0) return;
			await this.commitContributionCommand(
				scene,
				adapter,
				{
					kind: "timeline.batch",
					commandId: `ui-animation-preview-${generateUUID()}`,
					expectedRevision: adapter.describeRevision(),
					sceneId: scene.id,
					payload: {
						payloadVersion: 1,
						operations,
						ripplePolicy: this.editor.command.isRippleEnabled
							? "close"
							: "leave",
					},
				},
				undefined,
				this.animationSelectionPublication(
					expectedSelection,
					expectedSelection.selectedKeyframes,
					previousSelection,
				),
			);
		} finally {
			for (const [key] of overlayEntries)
				this.animationPreviewBases.delete(key);
			this.pendingPreviewCommits.delete(pending);
			this.refreshCommittingPreviews();
			this.notify();
		}
	}
	async commitPreview(): Promise<void> {
		const scene = this.editor.scenes.getActiveSceneOrNull();
		const adapter = this.editor.scenes.getHeadlessAdapter();
		for (const [key, entry] of this.animationPreviewIntents)
			if (entry.adapter !== adapter || entry.sceneId !== scene?.id)
				this.animationPreviewIntents.delete(key);
		for (const [key, patch] of this.animationPreviewOverlay)
			if (!this.isCurrentAnimationPreview(patch)) {
				this.animationPreviewOverlay.delete(key);
				this.animationPreviewBases.delete(key);
			}
		const semanticEntries = [...this.animationPreviewIntents.entries()].filter(
			([, entry]) => entry.adapter === adapter && entry.sceneId === scene?.id,
		);
		if (
			this.previewOverlay.size === 0 &&
			this.effectPreviewOverlay.size === 0 &&
			semanticEntries.length === 0
		)
			return;
		if (!scene) return;
		if (semanticEntries.length > 0) {
			await this.commitPreviewAnimationIntents();
			return;
		}
		if (
			[...this.previewOverlay.values()].some(
				(patch) =>
					"animations" in patch || "retime" in patch || "movements" in patch,
			)
		)
			throw new Error(
				"Animation, retime and movement preview commits require semantic intents",
			);
		const committedTracks = this.editor.scenes.getActiveSceneOrNull()?.tracks;
		if (!committedTracks) return;
		const contributions = [...this.effectPreviewOverlay.values()]
			.filter((patch) => this.isCurrentEffectPreview(patch))
			.map((patch) => {
				const copy = structuredClone(patch);
				const origin = this.effectPreviewOrigins.get(patch);
				if (origin) this.effectPreviewOrigins.set(copy, origin);
				const intents = this.maskPreviewIntents.get(patch);
				if (intents)
					this.maskPreviewIntents.set(copy, structuredClone(intents));
				return copy;
			});
		const legacy = [...this.previewOverlay].map(([elementId, patch]) => ({
			elementId,
			patch: structuredClone(patch),
		}));
		const elementPatches: PreviewElementPatch[] = [...legacy, ...contributions];
		if (elementPatches.length === 0) {
			this.effectPreviewOverlay.clear();
			this.notify();
			return;
		}
		if (
			legacy.some(({ patch }) =>
				Object.keys(patch).some((key) => !supportedPreviewFields.has(key)),
			)
		)
			throw new Error(
				"Mixed preview fields require typed intents; whole-scene snapshot commits are unsupported",
			);
		const updates = legacy.flatMap(({ elementId, patch }) =>
			[
				...committedTracks.overlay,
				committedTracks.main,
				...committedTracks.audio,
			]
				.filter((track) =>
					track.elements.some((element) => element.id === elementId),
				)
				.map((track) => ({ trackId: track.id, elementId, patch })),
		);
		const textOverrides = legacy.flatMap(({ elementId, patch }) => {
			if (patch.type !== undefined && patch.type !== "text") return [];
			const content = patch.params?.content;
			return typeof content === "string" ? [{ elementId, content }] : [];
		});
		const pending = Symbol("preview-commit");
		this.pendingPreviewCommits.set(pending, { elementPatches, textOverrides });
		this.refreshCommittingPreviews();
		this.previewOverlay.clear();
		this.effectPreviewOverlay.clear();
		this.previewTracksSnapshot = null;
		try {
			await this.commitContributionPreviews(contributions, updates);
		} finally {
			this.pendingPreviewCommits.delete(pending);
			this.refreshCommittingPreviews();
			this.notify();
		}
	}

	private async commitContributionPreviews(
		patches: readonly ParameterElementUpdate[],
		updates: readonly ParameterElementUpdate[] = [],
	): Promise<void> {
		await this.runEffectMutation(undefined, async (scene, adapter) => {
			const operations: TimelineBatchOperation[] = [];
			const appendOperations = (
				update: ParameterElementUpdate,
				includeMasks = true,
			) => {
				const { patch } = update;
				if (Object.hasOwn(patch, "params"))
					operations.push(
						...buildParameterOperations(scene.tracks, [
							{ ...update, patch: { params: patch.params } },
						]),
					);
				if (Object.hasOwn(patch, "effects"))
					operations.push(
						...effectListOperations(scene.tracks, [
							{
								...update,
								patch: {
									effects: (patch as Partial<VisualElement>).effects,
								} as Partial<TimelineElement>,
							},
						]),
					);
				if (includeMasks && Object.hasOwn(patch, "masks"))
					operations.push(
						...maskListOperations(scene.tracks, [
							{
								...update,
								patch: {
									masks: (patch as Partial<MaskableElement>).masks,
								} as Partial<TimelineElement>,
							},
						]),
					);
				const state: Partial<TimelineElement> = {};
				if ("hidden" in patch) Object.assign(state, { hidden: patch.hidden });
				if ("isSourceAudioEnabled" in patch)
					Object.assign(state, {
						isSourceAudioEnabled: patch.isSourceAudioEnabled,
					});
				if (Object.keys(state).length)
					operations.push(
						...elementStateOperations(scene.tracks, [
							{ ...update, patch: state },
						]),
					);
			};
			for (const update of updates) appendOperations(update);
			for (const patch of patches) {
				if (!this.isCurrentEffectPreview(patch)) continue;
				const intents = this.maskPreviewIntents.get(patch);
				appendOperations(patch, !intents);
				if (intents) {
					for (const intent of intents) {
						if (
							!maskTargets(scene.tracks, patch.trackId, patch.elementId).some(
								(element) =>
									element.masks?.some((mask) => mask.id === intent.maskId),
							)
						)
							return;
						operations.push({
							kind: "timeline.edit-mask",
							payload: {
								payloadVersion: 1,
								elementId: patch.elementId,
								sourceTrackId: patch.trackId,
								action: "params",
								maskId: intent.maskId,
								params: intent.params as Record<string, TimelineMaskJson>,
								localTime: intent.localTime,
								keyframeIds: intent.keyframeIds,
							},
						});
					}
				}
			}
			if (operations.length === 0) return;
			await this.commitContributionCommand(
				scene,
				adapter,
				{
					kind: "timeline.batch",
					commandId: `ui-contribution-preview-${generateUUID()}`,
					expectedRevision: adapter.describeRevision(),
					sceneId: scene.id,
					payload: { payloadVersion: 1, operations },
				},
				(command, document) => {
					const tracks = documentScene(document, scene.id).tracks;
					const prepared = operations.filter((operation) => {
						if (operation.kind !== "timeline.edit-mask") return true;
						const parsed = parseTimelineEditCommand({
							...command,
							kind: "timeline.edit-mask",
							payload: operation.payload,
						});
						if (!parsed || parsed.kind !== "timeline.edit-mask")
							throw new Error(
								"Locally constructed mask preview operation is invalid",
							);
						if (!hasMaskActionTarget(tracks, parsed.payload))
							throw skippedMaskMutation;
						return true;
					});
					if (prepared.length === 0) throw skippedMaskMutation;
					return {
						...command,
						kind: "timeline.batch",
						payload: { payloadVersion: 1, operations: prepared },
					};
				},
			);
		});
	}

	private refreshCommittingPreviews(): void {
		this.committingElementPatches = [];
		this.committingTextOverrides = [];
		for (const pending of this.pendingPreviewCommits.values()) {
			this.committingElementPatches.push(...pending.elementPatches);
			this.committingTextOverrides.push(...pending.textOverrides);
		}
	}

	discardPreview(): void {
		this.animationPreviewIntents.clear();
		this.animationPreviewOverlay.clear();
		this.animationPreviewBases.clear();
		if (
			this.previewOverlay.size === 0 &&
			this.effectPreviewOverlay.size === 0
		) {
			this.notify();
			return;
		}
		this.previewOverlay.clear();
		this.effectPreviewOverlay.clear();
		this.notify();
	}

	/**
	 * Drop uncommitted previews owned by one element without touching other
	 * controls' gestures or in-flight commits. Panel edits use this before a
	 * new gesture/static write so a stale whole-params overlay on the same
	 * element cannot shadow canonical state, while a sibling field on another
	 * element keeps previewing.
	 */
	discardPreviewForElement({ elementId }: { elementId: string }): void {
		let changed = this.previewOverlay.delete(elementId);
		for (const [key, patch] of this.effectPreviewOverlay) {
			if (patch.elementId !== elementId) continue;
			this.maskPreviewIntents.delete(patch);
			this.effectPreviewOrigins.delete(patch);
			this.effectPreviewOverlay.delete(key);
			changed = true;
		}
		for (const [key, entry] of this.animationPreviewIntents) {
			if (!entry.intents.some((intent) => intent.elementId === elementId))
				continue;
			this.animationPreviewIntents.delete(key);
			changed = true;
		}
		for (const [key, patch] of this.animationPreviewOverlay) {
			if (patch.elementId !== elementId) continue;
			this.animationPreviewOrigins.delete(patch);
			this.animationPreviewOverlay.delete(key);
			this.animationPreviewBases.delete(key);
			changed = true;
		}
		if (!changed) return;
		this.notify();
	}

	private applyPreviewOverlay(
		tracks: SceneTracks,
		includeContributions = true,
	): SceneTracks {
		const effectByReference = new Map(
			(includeContributions ? this.getPreviewElementPatches() : [])
				.filter((patch) => patch.trackId !== undefined)
				.map(({ trackId, elementId, patch }) => [
					`${trackId}\u0000${elementId}`,
					patch,
				]),
		);
		if (this.previewOverlay.size === 0 && effectByReference.size === 0)
			return tracks;

		const applyTrackOverlay = <TTrack extends TimelineTrack>(
			track: TTrack,
		): TTrack => {
			const hasOverlay = track.elements.some(
				(element) =>
					this.previewOverlay.has(element.id) ||
					effectByReference.has(`${track.id}\u0000${element.id}`),
			);
			if (!hasOverlay) {
				return track;
			}

			const nextElements = track.elements.map((element) => {
				const legacy = this.previewOverlay.get(element.id);
				const effect = effectByReference.get(`${track.id}\u0000${element.id}`);
				const overlay = (effect ? { ...legacy, ...effect } : legacy) as
					| Partial<TimelineElement>
					| undefined;
				if (!overlay) return element;
				return "retime" in overlay
					? applyElementUpdate({
							element,
							patch: overlay,
							context: { tracks, trackId: track.id },
						})
					: ({ ...element, ...overlay } as TimelineElement);
			});

			return { ...track, elements: nextElements } as TTrack;
		};

		// Preserve EVERY track group (the scene schema carries more than
		// overlay/main/audio — e.g. dedicated text/effect/graphic groups).
		// Rebuilding only a hardcoded subset silently dropped elements
		// from the preview tracks, so live gesture previews (text edits,
		// moves, resizes, mask drags) never reached the render tree until
		// a forced refresh.
		const result = { ...tracks } as Record<string, unknown>;
		for (const key of Object.keys(result)) {
			const group = result[key];
			if (Array.isArray(group)) {
				result[key] = (group as TimelineTrack[]).map(applyTrackOverlay);
			} else if (
				typeof group === "object" &&
				group !== null &&
				"elements" in group
			) {
				result[key] = applyTrackOverlay(group as TimelineTrack);
			}
		}
		return result as unknown as SceneTracks;
	}
	async pasteElements({
		time,
		items,
	}: {
		time: MediaTime;
		items: readonly ElementClipboardItem[];
	}): Promise<ElementRef[]> {
		if (items.length === 0) return [];
		const requestedItems = structuredClone(items);
		const expectedSelection = structuredClone(
			this.editor.selection.getSnapshot(),
		);
		const tracks = new Map<string, TimelinePasteGroup>();
		for (const item of requestedItems) {
			const elementData = item.element as Record<string, unknown>;
			if (Object.hasOwn(elementData, "id"))
				throw new Error("Clipboard element data must not contain id");
			const existing = tracks.get(item.trackId);
			if (existing) {
				if (existing.trackType !== item.trackType)
					throw new Error("Clipboard track type conflict");
				existing.elements.push({
					newElementId: generateUUID(),
					elementData: structuredClone(item.element) as Record<string, unknown>,
				});
				continue;
			}
			tracks.set(item.trackId, {
				sourceTrackId: item.trackId,
				newTrackId: generateUUID(),
				trackType: item.trackType,
				elements: [
					{
						newElementId: generateUUID(),
						elementData: structuredClone(item.element) as Record<
							string,
							unknown
						>,
					},
				],
			});
		}
		const requestedElements = [...tracks.values()].flatMap((group) =>
			group.elements.map(({ newElementId }) => ({ newElementId })),
		);
		const payload: TimelinePastePayload = {
			payloadVersion: 1,
			time: Number(time),
			tracks: [...tracks.values()],
		};
		let pasted: ElementRef[] = [];
		await this.runTrackMutation(async (scene, adapter) => {
			const command: TimelinePasteCommand = {
				kind: "timeline.paste",
				commandId: `ui-paste-${generateUUID()}`,
				sceneId: scene.id,
				expectedRevision: adapter.describeRevision(),
				payload,
			};
			await this.commitTrackCommand(
				scene,
				adapter,
				command,
				undefined,
				undefined,
				{
					expectedSelection,
					previousSelection: expectedSelection,
					resolve: (document) => {
						pasted = pastedReferencesFromDocument(
							document,
							scene.id,
							requestedElements,
						);
					},
					apply: () => {
						if (pasted.length > 0)
							this.editor.selection.setSelectedElements({
								elements: pasted,
							});
					},
				},
			);
		});
		return pasted;
	}

	async duplicateElements({
		elements,
	}: {
		elements: { trackId: string; elementId: string }[];
	}): Promise<{ trackId: string; elementId: string }[]> {
		if (elements.length === 0) return [];
		const expectedSelection = structuredClone(
			this.editor.selection.getSnapshot(),
		);
		const references = new Map<
			string,
			{ trackId: string; elementId: string }
		>();
		for (const reference of elements) {
			const key = `${reference.trackId}\u0000${reference.elementId}`;
			if (!references.has(key)) references.set(key, reference);
		}
		const tracks = new Map<
			string,
			{
				sourceTrackId: string;
				newTrackId: string;
				elements: { elementId: string; newElementId: string }[];
			}
		>();
		for (const { trackId, elementId } of references.values()) {
			let track = tracks.get(trackId);
			if (!track) {
				track = {
					sourceTrackId: trackId,
					newTrackId: generateUUID(),
					elements: [],
				};
				tracks.set(trackId, track);
			}
			track.elements.push({ elementId, newElementId: generateUUID() });
		}
		const requestedTracks = [...tracks.values()];
		let duplicated: { trackId: string; elementId: string }[] = [];
		await this.runTrackMutation(async (scene, adapter) => {
			await this.commitTrackCommand(
				scene,
				adapter,
				{
					kind: "timeline.duplicate",
					commandId: `ui-duplicate-${generateUUID()}`,
					sceneId: scene.id,
					expectedRevision: adapter.describeRevision(),
					payload: { payloadVersion: 1, tracks: requestedTracks },
				},
				undefined,
				(pending) => {
					if (pending.kind !== "timeline.duplicate") return pending;
					return {
						...pending,
						payload: { ...pending.payload, tracks: requestedTracks },
					};
				},
				{
					expectedSelection,
					previousSelection: expectedSelection,
					resolve: (document) => {
						duplicated = duplicatedReferencesFromDocument(
							document,
							scene.id,
							requestedTracks,
						);
					},
					apply: () => {
						if (duplicated.length > 0)
							this.editor.selection.setSelectedElements({
								elements: duplicated,
							});
					},
				},
			);
		});
		return duplicated;
	}

	async toggleElementsVisibility({
		elements,
	}: {
		elements: { trackId: string; elementId: string }[];
	}): Promise<void> {
		await this.runTrackMutation(async (scene, adapter) => {
			const operations = visibilityOperations(scene.tracks, elements);
			if (operations.length === 0) return;
			await this.commitTrackCommand(
				scene,
				adapter,
				{
					kind: "timeline.batch",
					commandId: `ui-visibility-${generateUUID()}`,
					expectedRevision: adapter.describeRevision(),
					sceneId: scene.id,
					payload: { payloadVersion: 1, operations },
				},
				undefined,
				(command, document) => ({
					...command,
					kind: "timeline.batch",
					payload: {
						payloadVersion: 1,
						operations: visibilityOperations(
							documentScene(document, scene.id).tracks,
							elements,
						),
					},
				}),
			);
		});
	}

	async toggleElementsMuted({
		elements,
	}: {
		elements: { trackId: string; elementId: string }[];
	}): Promise<void> {
		await this.runTrackMutation(async (scene, adapter) => {
			const operations = muteOperations(scene.tracks, elements);
			if (operations.length === 0) return;
			await this.commitTrackCommand(
				scene,
				adapter,
				{
					kind: "timeline.batch",
					commandId: `ui-muted-${generateUUID()}`,
					expectedRevision: adapter.describeRevision(),
					sceneId: scene.id,
					payload: { payloadVersion: 1, operations },
				},
				undefined,
				(command, document) => ({
					...command,
					kind: "timeline.batch",
					payload: {
						payloadVersion: 1,
						operations: muteOperations(
							documentScene(document, scene.id).tracks,
							elements,
						),
					},
				}),
			);
		});
	}

	getPreviewTracks(): SceneTracks | null {
		const committed = this.editor.scenes.getActiveSceneOrNull()?.tracks;
		if (!committed) return null;
		const hasOverlay =
			this.previewOverlay.size > 0 ||
			this.effectPreviewOverlay.size > 0 ||
			this.animationPreviewOverlay.size > 0 ||
			this.committingElementPatches.some(
				(patch) => patch.trackId !== undefined,
			);
		if (!hasOverlay) return committed;
		if (
			this.previewOverlay.size === 0 &&
			!this.getPreviewElementPatches().some(
				(patch) => patch.trackId !== undefined,
			)
		) {
			return committed;
		}
		const cached = this.previewTracksSnapshot;
		if (cached?.tracks === committed && cached.version === this._version) {
			return cached.value;
		}
		const value = this.applyPreviewOverlay(committed);
		this.previewTracksSnapshot = {
			tracks: committed,
			version: this._version,
			value,
		};
		return value;
	}

	/** Camera-only samples can advance while an earlier preview frame prepares. */
	getVersion({ includePanoramaPreview = true } = {}): number {
		return includePanoramaPreview
			? this._version
			: this._version - this.panoramaPreviewVersion;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	forceNotify(): void {
		this.notify();
	}

	private notify({ panoramaPreviewOnly = false } = {}): void {
		this._version++;
		if (panoramaPreviewOnly) this.panoramaPreviewVersion++;
		this.listeners.forEach((fn) => {
			fn();
		});
	}

	private getElementByRef({
		trackId,
		elementId,
	}: {
		trackId: string;
		elementId: string;
	}): TimelineElement | undefined {
		return this.getTrackById({ trackId })?.elements.find(
			(element) => element.id === elementId,
		);
	}

	private findTrackIdForElement({
		elementId,
	}: {
		elementId: string;
	}): string | null {
		const activeScene = this.editor.scenes.getActiveSceneOrNull();
		if (!activeScene) {
			return null;
		}

		if (
			activeScene.tracks.main.elements.some(
				(element) => element.id === elementId,
			)
		) {
			return activeScene.tracks.main.id;
		}

		for (const track of activeScene.tracks.overlay) {
			if (track.elements.some((element) => element.id === elementId)) {
				return track.id;
			}
		}

		for (const track of activeScene.tracks.audio) {
			if (track.elements.some((element) => element.id === elementId)) {
				return track.id;
			}
		}

		return null;
	}

	updateTracks(newTracks: SceneTracks): void {
		this.previewOverlay.clear();
		this.effectPreviewOverlay.clear();
		this.animationPreviewIntents.clear();
		this.animationPreviewOverlay.clear();
		this.animationPreviewBases.clear();
		this.previewTracksSnapshot = null;
		this.editor.scenes.updateSceneTracks({ tracks: newTracks });
		this.notify();
	}
}

/** Preview-only commits (gesture drags) keep the local overlay path;
 * only settled commits go through the protocol. */
function pushHistoryIsPreviewOnly(pushHistory: boolean): boolean {
	return !pushHistory;
}

function duplicatedReferencesFromDocument(
	document: ProjectDocument,
	sceneId: string,
	requestedTracks: readonly {
		sourceTrackId: string;
		newTrackId: string;
		elements: readonly { elementId: string; newElementId: string }[];
	}[],
): { trackId: string; elementId: string }[] {
	const tracks = documentScene(document, sceneId).tracks;
	const canonicalTracks = [...tracks.overlay, tracks.main, ...tracks.audio];
	const requestedBySource = new Map(
		requestedTracks.map((track) => [track.sourceTrackId, track]),
	);
	const trackById = new Map(canonicalTracks.map((track) => [track.id, track]));
	const elementIdsByTrack = new Map<string, Set<string>>();
	return canonicalTracks.flatMap((sourceTrack) => {
		const requested = requestedBySource.get(sourceTrack.id);
		if (!requested) return [];
		const destinationTrack = trackById.get(requested.newTrackId);
		if (!destinationTrack) return [];
		let destinationElementIds = elementIdsByTrack.get(destinationTrack.id);
		if (!destinationElementIds) {
			destinationElementIds = new Set(
				destinationTrack.elements.map((element) => element.id),
			);
			elementIdsByTrack.set(destinationTrack.id, destinationElementIds);
		}
		const duplicateBySourceElement = new Map(
			requested.elements.map((element) => [element.elementId, element]),
		);
		return sourceTrack.elements.flatMap((sourceElement) => {
			const duplicate = duplicateBySourceElement.get(sourceElement.id);
			if (!duplicate || !destinationElementIds.has(duplicate.newElementId))
				return [];
			return [
				{ trackId: destinationTrack.id, elementId: duplicate.newElementId },
			];
		});
	});
}

function pastedReferencesFromDocument(
	document: ProjectDocument,
	sceneId: string,
	requested: readonly { newElementId: string }[],
): ElementRef[] {
	const tracks = documentScene(document, sceneId).tracks;
	const canonicalTracks = [...tracks.overlay, tracks.main, ...tracks.audio];
	return requested.flatMap(({ newElementId }) => {
		for (const track of canonicalTracks) {
			if (track.elements.some((element) => element.id === newElementId))
				return [{ trackId: track.id, elementId: newElementId }];
		}
		return [];
	});
}
/** Build the wire `timeline.trim` command from manager-level values. */
function buildTrimEditCommand({
	sceneId,
	elementId,
	trimStart,
	trimEnd,
	startTime,
	duration,
	ripplePolicy,
	expectedRevision,
}: {
	sceneId: string;
	elementId: string;
	trimStart: MediaTime;
	trimEnd: MediaTime;
	startTime?: MediaTime;
	duration?: MediaTime;
	ripplePolicy?: "close" | "leave";
	expectedRevision: number;
}): TimelineEditCommand {
	const payload: Record<string, number | string> = {
		payloadVersion: 1,
		elementId,
	};
	payload.trimStart = Number(trimStart);
	payload.trimEnd = Number(trimEnd);
	if (startTime !== undefined) payload.startTime = Number(startTime);
	if (duration !== undefined) payload.duration = Number(duration);
	if (ripplePolicy !== undefined) payload.ripplePolicy = ripplePolicy;
	return {
		kind: "timeline.trim",
		commandId: `ui-trim-${crypto.randomUUID()}`,
		expectedRevision,
		sceneId,
		payload: payload as never,
	};
}

/** Build the wire `timeline.move` command for one existing-track move. */
function buildMoveEditCommand({
	sceneId,
	move,
	ripplePolicy,
	expectedRevision,
}: {
	sceneId: string;
	move: PlannedElementMove;
	ripplePolicy: "close" | "leave";
	expectedRevision: number;
}): Extract<TimelineEditCommand, { kind: "timeline.move" }> {
	return {
		kind: "timeline.move",
		commandId: `ui-move-${crypto.randomUUID()}`,
		expectedRevision,
		sceneId,
		payload: {
			payloadVersion: 1,
			elementId: move.elementId,
			sourceTrackId: move.sourceTrackId,
			toTrackId: move.targetTrackId,
			startTime: Number(move.newStartTime),
			ripplePolicy,
		},
	};
}
