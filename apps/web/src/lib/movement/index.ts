import { EditorCore } from "@/core";
import type { MovementIntent } from "@/core/managers/movement-intent";
import type { HeadlessProjectAdapter } from "@/core/managers/headless-project-adapter";
import { findTrackInSceneTracks } from "@/lib/timeline";
import type { MovementPreset, MovementRange } from "@rimecut/api";
import type {
	TimelineMovementStartPolicy,
	TimelineMovementTimingPolicy,
} from "@rimecut/api/headless";
import { generateUUID } from "@/utils/id";

export * from "./evaluator";

type MovementReference = {
	trackId: string;
	elementId: string;
	movementId: string;
};

type MovementEasing = [number, number, number, number];

export type MovementRangeUpdate = MovementReference & {
	patch?: Partial<Pick<MovementRange, "startTime" | "duration">>;
	timingPolicy?: TimelineMovementTimingPolicy;
	fovEndpoints?: { start: number; end: number };
	channelCurve?: {
		propertyPath: string;
		segmentIndex: number;
		easing: MovementEasing | null;
	};
	transitionEasing?: MovementEasing | null;
};

type MovementEditOrigin = {
	sceneId: string;
	adapter: HeadlessProjectAdapter;
};

function movementEditOrigin(editor: EditorCore): MovementEditOrigin {
	const adapter = editor.scenes.getHeadlessAdapter();
	if (!adapter)
		throw new Error("Movement edits require an active headless Session");
	return {
		sceneId: editor.scenes.getActiveScene().id,
		adapter,
	};
}

function requireMovementEditOrigin(
	editor: EditorCore,
	origin: MovementEditOrigin,
): void {
	if (
		editor.scenes.getHeadlessAdapter() !== origin.adapter ||
		editor.scenes.getActiveSceneOrNull()?.id !== origin.sceneId
	) {
		throw new Error(
			"Movement edit Session or scene changed before publication",
		);
	}
}

function getCanonicalMovementRange(
	editor: EditorCore,
	origin: MovementEditOrigin,
	{ trackId, elementId, movementId }: MovementReference,
): MovementRange {
	requireMovementEditOrigin(editor, origin);
	const scene = editor.scenes
		.getScenes()
		.find((scene) => scene.id === origin.sceneId);
	const track =
		scene && findTrackInSceneTracks({ tracks: scene.tracks, trackId });
	const element = track?.elements.find((element) => element.id === elementId);
	const movement =
		element && "movements" in element
			? element.movements?.find((movement) => movement.id === movementId)
			: undefined;
	if (!movement) {
		throw new Error(
			`Movement range with id '${movementId}' not found on element '${elementId}'.`,
		);
	}
	return movement;
}

export async function applyMovementPreset(
	{
		trackId,
		elementId,
		preset,
		startTime,
		startPolicy,
	}: {
		trackId: string;
		elementId: string;
		preset: MovementPreset;
		startTime: number;
		startPolicy?: TimelineMovementStartPolicy;
	},
	editor: EditorCore = EditorCore.getInstance(),
): Promise<MovementRange> {
	const origin = movementEditOrigin(editor);
	const movementId = generateUUID();
	await editor.timeline.editMovementIntents({
		edits: [
			{
				trackId,
				elementId,
				action: "apply-preset",
				movementId,
				startTime,
				...(startPolicy === undefined ? {} : { startPolicy }),
				preset: {
					id: preset.id,
					label: preset.label,
					duration: preset.duration,
					channels: preset.channels,
					params: preset.params,
					...(preset.relativeChannels === undefined
						? {}
						: { relativeChannels: preset.relativeChannels }),
				},
			},
		],
	});
	return getCanonicalMovementRange(editor, origin, {
		trackId,
		elementId,
		movementId,
	});
}

function movementUpdateIntents({
	trackId,
	elementId,
	movementId,
	patch,
	timingPolicy,
	fovEndpoints,
	channelCurve,
	transitionEasing,
}: MovementRangeUpdate): MovementIntent[] {
	const reference = { trackId, elementId, movementId };
	const edits: MovementIntent[] = [];
	if (patch?.startTime !== undefined || patch?.duration !== undefined) {
		edits.push({
			...reference,
			action: "update-range",
			...(patch.startTime === undefined ? {} : { startTime: patch.startTime }),
			...(patch.duration === undefined ? {} : { duration: patch.duration }),
			...(timingPolicy === undefined ? {} : { timingPolicy }),
		});
	}
	if (fovEndpoints !== undefined) {
		edits.push({
			...reference,
			action: "set-fov-endpoints",
			startFov: fovEndpoints.start,
			endFov: fovEndpoints.end,
		});
	}
	if (channelCurve !== undefined) {
		edits.push({ ...reference, action: "set-channel-curve", ...channelCurve });
	}
	if (transitionEasing !== undefined) {
		edits.push({
			...reference,
			action: "set-transition-easing",
			easing: transitionEasing,
		});
	}
	return edits;
}

export async function updateMovementRanges(
	{
		updates,
	}: {
		updates: readonly MovementRangeUpdate[];
	},
	editor: EditorCore = EditorCore.getInstance(),
): Promise<MovementRange[]> {
	const origin = movementEditOrigin(editor);
	await editor.timeline.editMovementIntents({
		edits: updates.flatMap(movementUpdateIntents),
	});
	return updates.map((reference) =>
		getCanonicalMovementRange(editor, origin, reference),
	);
}

export async function updateMovementRange(
	update: MovementRangeUpdate,
	editor: EditorCore = EditorCore.getInstance(),
): Promise<MovementRange> {
	const [movement] = await updateMovementRanges({ updates: [update] }, editor);
	return movement;
}

export async function removeMovementRange(
	reference: MovementReference,
	editor: EditorCore = EditorCore.getInstance(),
): Promise<void> {
	const origin = movementEditOrigin(editor);
	await editor.timeline.editMovementIntents({
		edits: [{ ...reference, action: "remove" }],
	});
	requireMovementEditOrigin(editor, origin);
}
