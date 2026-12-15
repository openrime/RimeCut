import { afterEach, expect, spyOn, test } from "bun:test";
import { executeTimelineEditJson } from "rimecut-wasm";
import type { ProjectDocument } from "@rimecut/api/headless";
import type { EditOutcome } from "@rimecut/api/headless/host";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import { EditorCore } from "@/core";
import { CommandManager } from "@/core/managers/commands";
import { createHeadlessProjectAdapter } from "@/core/managers/headless-project-adapter";
import { ScenesManager } from "@/core/managers/scenes-manager";
import { SelectionManager } from "@/core/managers/selection-manager";
import { TimelineManager } from "@/core/managers/timeline-manager";
import { getElementKeyframes } from "@/lib/animation/keyframe-query";
import { getChannelEntriesFromData } from "@/lib/animation/channel-data";
import { registerDefaultEffects } from "@/lib/effects";
import { registerDefaultGraphics } from "@/lib/graphics";
import { buildDefaultMaskInstance, registerDefaultMasks } from "@/lib/masks";
import { elementParamRegistry } from "@/lib/params/registry";
import type { TScene } from "@/lib/timeline";
import {
	effect,
	mt,
	sceneWithTracks,
	textElement,
	textTrack,
	videoElement,
} from "@/test-utils/factories";
import { createToolContext } from "../tool-context";
import { registerAllTools, ToolRegistry } from "../index";
import { createAddElementEffectTool } from "../effect/add-element-effect";
import { createAddMaskTool } from "../graphic/add-mask";
import { createReplaceTemplateMediaTool } from "../template/replace-template-media";
import { createModifyTemplateParamsTool } from "../template/modify-template-params";
import seed from "../../../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";

let restoreInstance: (() => void) | undefined;
let disposeFixture: (() => Promise<void>) | undefined;
afterEach(async () => {
	restoreInstance?.();
	restoreInstance = undefined;
	ToolRegistry.clear();
	await disposeFixture?.();
	disposeFixture = undefined;
});

async function fixture(change?: (scene: TScene) => void) {
	registerDefaultMasks();
	registerDefaultEffects();
	registerDefaultGraphics();
	const initialScene = sceneWithTracks({
		overrides: { id: "scene-main" },
		mainElements: [
			videoElement({
				id: "clip",
				mediaId: "m1",
				sourceDuration: mt(5),
				masks: [
					{
						...buildDefaultMaskInstance({ maskType: "rectangle" }),
						id: "mask",
					},
				],
			}),
		],
		overlayTracks: [
			textTrack({ id: "titles", elements: [textElement({ id: "title" })] }),
		],
	});
	change?.(initialScene);
	const base = structuredClone(seed.seed) as ProjectDocument;
	const document: ProjectDocument = {
		...base,
		currentSceneId: initialScene.id,
		revision: { counter: 0, hash: "0".repeat(64) },
		scenes: [
			{
				...base.scenes[0],
				sceneId: initialScene.id,
				payload: {
					...base.scenes[0].payload,
					sceneId: initialScene.id,
					scenePayload: JSON.parse(JSON.stringify(initialScene)),
				},
			},
		],
	};
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) =>
			JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as EditOutcome,
	}).openSession({ document });
	const adapter = createHeadlessProjectAdapter(session);
	const editor = Object.create(null) as EditorCore;
	const project = {
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 1920, height: 1080 },
		},
		metadata: { id: document.projectId },
	};
	Object.assign(editor, {
		getHeadlessSession: () => session,
		project: {
			getActive: () => project,
			getActiveOrNull: () => project,
			setActiveProject: ({ project: next }: { project: typeof project }) =>
				Object.assign(project, next),
		},
		save: { markDirty: () => undefined },
		media: { getAssets: () => [] },
		playback: { getCurrentTime: () => mt(0) },
	});
	Object.assign(editor, {
		scenes: new ScenesManager(editor),
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
		timeline: new TimelineManager(editor),
	});
	editor.scenes.initializeScenes({
		scenes: [initialScene],
		currentSceneId: initialScene.id,
	});
	editor.scenes.attachHeadlessSession(adapter);
	disposeFixture = async () => {
		editor.scenes.attachHeadlessSession(null);
		await session.dispose();
	};
	const instance = spyOn(EditorCore, "getInstance").mockReturnValue(editor);
	restoreInstance = () => instance.mockRestore();
	registerAllTools();
	const ctx = createToolContext(() => editor);
	const tool = (name: string) => {
		const found = ToolRegistry.getAll().find(
			(candidate) => candidate.name === name,
		);
		if (!found) throw new Error(`Tool ${name} is not registered`);
		return found;
	};
	return {
		session,
		editor,
		initialScene,
		scene: () => editor.scenes.getActiveScene(),
		history: editor.command.getHistoryEntries(),
		command: editor.command,
		ctx,
		tool,
	};
}

function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Expected result object");
	return value as Record<string, unknown>;
}

function key(result: unknown): Record<string, unknown> {
	const data = object(object(result).data);
	return object(data.keyframe);
}

test("add_element_effect persists through Session and undo/redo", async () => {
	const { session, editor } = await fixture((scene) => {
		scene.tracks.main.elements = [
			videoElement({ id: "effect-target", effects: [] }),
		];
	});
	const setScenes = spyOn(editor.scenes, "setScenes");
	const result = await createAddElementEffectTool(
		createToolContext(() => editor),
	).execute({
		elementId: "effect-target",
		effectType: "blur",
		params: { intensity: 0.8 },
	});
	expect(result.success).toBe(true);
	expect(setScenes).not.toHaveBeenCalled();
	const visualTarget = () =>
		editor.scenes
			.getActiveScene()
			.tracks.main.elements.find(
				(item) => item.id === "effect-target",
			) as import("@/lib/timeline").VisualElement;
	const readEffects = async () => {
		await session.snapshot();
		return visualTarget().effects;
	};
	expect(await readEffects()).toHaveLength(1);
	expect(editor.command.canUndo()).toBe(true);
	await editor.command.undo();
	expect(visualTarget().effects).toEqual([]);
	await editor.command.redo();
	expect(visualTarget().effects).toHaveLength(1);
});

test("add_mask persists the portable mask through Session and undo/redo", async () => {
	const { session, editor } = await fixture((scene) => {
		scene.tracks.main.elements = [
			videoElement({ id: "mask-target", masks: [] }),
		];
	});
	const setScenes = spyOn(editor.scenes, "setScenes");
	const maskTarget = () =>
		editor.scenes
			.getActiveScene()
			.tracks.main.elements.find(
				(item) => item.id === "mask-target",
			) as import("@/lib/timeline").MaskableElement;
	const result = await createAddMaskTool(
		createToolContext(() => editor),
	).execute({
		elementId: "mask-target",
		maskType: "rectangle",
	});
	expect(result.success).toBe(true);
	expect(setScenes).not.toHaveBeenCalled();
	expect(maskTarget().masks).toHaveLength(1);
	expect((await session.snapshot()).scenes).toHaveLength(1);
	await editor.command.undo();
	expect(maskTarget().masks).toEqual([]);
	await editor.command.redo();
	expect(maskTarget().masks).toHaveLength(1);
});

test("template media-slot replacement refuses unsupported direct projection mutation", async () => {
	const { session, editor } = await fixture((scene) => {
		const templateScene = structuredClone(scene);
		scene.tracks.main.elements = [
			{
				id: "template-target",
				type: "template-clip",
				name: "Template",
				startTime: mt(0),
				duration: mt(1),
				trimStart: mt(0),
				trimEnd: mt(0),
				params: {},
				templateId: "template",
				templateScene,
				templateMeta: {
					name: "Template",
					editableTexts: [],
					replaceableMedia: [
						{
							elementId: "slot",
							name: "Slot",
							type: "video",
							currentAsset: "old-media",
						},
					],
				},
				textOverrides: {},
				mediaOverrides: {},
			} as never,
		];
	});
	const setScenes = spyOn(editor.scenes, "setScenes");
	const before = await session.snapshot();
	const context = createToolContext(() => editor);
	const result = await createReplaceTemplateMediaTool(context).execute({
		elementId: "template-target",
		slotId: "slot",
		mediaAssetId: "replacement",
	});
	expect(result.success).toBe(false);
	expect(setScenes).not.toHaveBeenCalled();
	expect(await session.snapshot()).toEqual(before);
});

test("modify_template_params reports missing Session command instead of mutating scene projection", async () => {
	const { session, editor } = await fixture((scene) => {
		scene.templateMeta = {
			templateId: "template",
			appliedParams: { title: "Old" },
		} as never;
	});
	Object.assign(editor, {
		templates: {
			getTemplate: () => ({ params: [{ key: "title", type: "text" }] }),
		},
	});
	const setScenes = spyOn(editor.scenes, "setScenes");
	const tool = createModifyTemplateParamsTool(createToolContext(() => editor));
	const result = await tool.execute({ paramUpdates: { title: "New" } });
	expect(result.success).toBe(false);
	expect(setScenes).not.toHaveBeenCalled();
	const after = await session.snapshot();
	expect(JSON.stringify(after.scenes)).toContain('"title":"Old"');
});

test("upsert rejects an absent mask rather than reporting a successful no-op", async () => {
	const { tool, history, scene } = await fixture();
	const result = await tool("upsert_keyframe").execute({
		elementId: "clip",
		propertyPath: "masks.absent.params.centerX",
		time: 0.5,
		value: 0.25,
	});
	expect(result.success).toBe(false);
	expect(history).toHaveLength(0);
	expect(
		getElementKeyframes({ element: scene().tracks.main.elements[0] }),
	).toEqual([]);
});

test("upsert returns the persisted keyframe ID and converts local seconds exactly once", async () => {
	const { tool, scene, ctx } = await fixture();
	const result = await tool("upsert_keyframe").execute({
		elementId: "clip",
		propertyPath: "transform.positionX",
		time: 0.5,
		value: 240,
	});
	expect(result.success).toBe(true);
	const actual = getElementKeyframes({
		element: scene().tracks.main.elements[0],
	})[0];
	expect(actual.time).toBe(mt(0.5));
	expect(actual.value).toBe(240);
	expect(key(result)).toMatchObject({ id: actual.id, time: 0.5, value: 240 });
	expect(ctx.convert.toSeconds(actual.time)).toBe(0.5);
});

test("freeform point component keyframes use the canonical mask descriptor and survive Session undo/redo", async () => {
	const { tool, scene, editor } = await fixture((source) => {
		const target = source.tracks.main.elements[0];
		if (!target || !("masks" in target))
			throw new Error("fixture mask missing");
		const freeform = buildDefaultMaskInstance({ maskType: "freeform" });
		if (freeform.type !== "freeform")
			throw new Error("fixture mask type mismatch");
		target.masks = [
			{
				...freeform,
				id: "mask",
				params: {
					...freeform.params,
					path: [
						{ id: "anchor-a", x: -0.4, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
					],
				},
			},
		];
	});
	const propertyPath = "masks.mask.params.path.anchor-a.x";
	const listed = await tool("list_animatable_properties").execute({
		elementId: "clip",
	});
	const properties = object(listed.data).properties as Record<
		string,
		unknown
	>[];
	expect(
		properties.some((property) => property.propertyPath === propertyPath),
	).toBe(true);
	const written = await tool("upsert_keyframe").execute({
		elementId: "clip",
		propertyPath,
		time: 0.5,
		value: 0.2,
	});
	expect(written.success).toBe(true);
	const channel = scene().tracks.main.elements[0].animations?.[propertyPath];
	expect(channel && "keys" in channel ? channel.keys : []).toMatchObject([
		{ time: mt(0.5), value: 0.2 },
	]);
	await editor.command.undo();
	expect(
		scene().tracks.main.elements[0].animations?.[propertyPath],
	).toBeUndefined();
	await editor.command.redo();
	expect(
		scene().tracks.main.elements[0].animations?.[propertyPath],
	).toBeDefined();
});

test("remove rejects an absent or wrong-path key without adding undo history", async () => {
	const { tool, history } = await fixture();
	const result = await tool("upsert_keyframe").execute({
		elementId: "clip",
		propertyPath: "opacity",
		time: 0,
		value: 0.5,
	});
	const id = key(result).id;
	for (const args of [
		{ propertyPath: "opacity", keyframeId: "absent" },
		{ propertyPath: "transform.positionX", keyframeId: id },
	]) {
		expect(
			(await tool("remove_keyframe").execute({ elementId: "clip", ...args }))
				.success,
		).toBe(false);
	}
	expect(history).toHaveLength(1);
});

test("tool discovery, mask write/read/move/curve/delete and undo form a real command loop", async () => {
	const { tool, command, scene } = await fixture();
	for (const name of ["list_animatable_properties", "get_keyframes"])
		expect(tool(name).annotations?.readOnly).toBe(true);
	const listed = await tool("list_animatable_properties").execute({
		elementId: "clip",
	});
	const properties = object(listed.data).properties as Record<
		string,
		unknown
	>[];
	expect(
		properties.some(
			(property) => property.propertyPath === "masks.mask.params.centerX",
		),
	).toBe(true);
	expect(
		properties.find(
			(property) => property.propertyPath === "transform.positionX",
		),
	).toMatchObject({
		unit: "pixels",
		coordinateSystem: "center0",
		baseValue: 0,
	});
	const args = { elementId: "clip", propertyPath: "masks.mask.params.centerX" };
	const written = await tool("upsert_keyframe").execute({
		...args,
		time: 0.5,
		value: 0.25,
	});
	const id = key(written).id;
	const read = await tool("get_keyframes").execute(args);
	expect(object(read.data).keyframes).toMatchObject([
		{ id, time: 0.5, value: 0.25 },
	]);
	expect(
		(await tool("upsert_keyframe").execute({ ...args, time: 2, value: 0.75 }))
			.success,
	).toBe(true);
	expect(
		(await tool("move_keyframe").execute({ ...args, keyframeId: id, time: 1 }))
			.success,
	).toBe(true);
	const curve = await tool("update_keyframe_curve").execute({
		...args,
		keyframeId: id,
		componentKey: "value",
		patch: {
			segmentToNext: "bezier",
			tangentMode: "broken",
			rightHandle: { dt: 0.25, dv: 0.1 },
		},
	});
	expect(curve.success).toBe(true);
	const channel = getChannelEntriesFromData({
		data: scene().tracks.main.elements[0].animations?.[args.propertyPath],
	})[0][1];
	expect(channel.keys[0]).toMatchObject({
		time: mt(1),
		rightHandle: { dt: mt(0.25), dv: 0.1 },
	});
	expect(
		(await tool("remove_keyframe").execute({ ...args, keyframeId: id }))
			.success,
	).toBe(true);
	expect(
		getElementKeyframes({ element: scene().tracks.main.elements[0] }),
	).toMatchObject([{ time: mt(2), value: 0.75 }]);
	await command.undo();
	expect(
		getElementKeyframes({ element: scene().tracks.main.elements[0] })[0].id,
	).toBe(id as string);
});

test("invalid types, nonfinite numbers, out-of-bounds time and scalar channel mismatches fail before mutation", async () => {
	const { tool, history } = await fixture();
	for (const extra of [
		{ value: "wrong" },
		{ value: true },
		{ value: Number.NaN },
		{ value: Number.POSITIVE_INFINITY },
		{ time: Number.NaN },
		{ time: Number.POSITIVE_INFINITY },
		{ time: -0.000001 },
		{ time: 6 },
		{ interpolation: null },
	]) {
		expect(
			(
				await tool("upsert_keyframe").execute({
					elementId: "clip",
					propertyPath: "opacity",
					time: 0,
					value: 0.5,
					...extra,
				})
			).success,
		).toBe(false);
	}
	expect(history).toHaveLength(0);
});

test("batch validates descriptors and returns actual IDs for accepted entries", async () => {
	const { tool, scene } = await fixture();
	const result = await tool("batch_keyframes").execute({
		keyframes: [
			{
				elementId: "clip",
				propertyPath: "masks.absent.params.centerX",
				time: 0,
				value: 0.2,
			},
			{ elementId: "clip", propertyPath: "opacity", time: 0.5, value: 0.2 },
		],
	});
	const data = object(result.data);
	const results = data.results as Record<string, unknown>[];
	expect(results[0].success).toBe(false);
	expect(results[1].success).toBe(true);
	expect(object(results[1].keyframe).id).toBe(
		getElementKeyframes({ element: scene().tracks.main.elements[0] })[0].id,
	);
});

test("color returns every component ID while primary ID removes the shared-time group", async () => {
	const { tool, ctx } = await fixture();
	const args = { elementId: "title", propertyPath: "color" };
	const result = await tool("upsert_keyframe").execute({
		...args,
		time: 0.5,
		value: "#ff0000",
	});
	expect(result.success).toBe(true);
	const frame = key(result);
	const components = frame.components as Record<string, unknown>[];
	expect(components.map((component) => component.componentKey).sort()).toEqual([
		"a",
		"b",
		"g",
		"r",
	]);
	expect(new Set(components.map((component) => component.id)).size).toBe(1);
	expect(
		(await tool("remove_keyframe").execute({ ...args, keyframeId: frame.id }))
			.success,
	).toBe(true);
	const title = ctx.resolve.element("title");
	if (!title) throw new Error("Missing title fixture");
	expect(getElementKeyframes({ element: title.element })).toEqual([]);
});

test("retime.speed retains its special source-domain contract and returns the actual projected key", async () => {
	const { tool, scene } = await fixture();
	const args = { elementId: "clip", propertyPath: "retime.speed" };
	const result = await tool("upsert_keyframe").execute({
		...args,
		time: 1,
		value: 2,
	});
	expect(result.success).toBe(true);
	const actual = getElementKeyframes({
		element: scene().tracks.main.elements[0],
	})[0];
	expect(key(result)).toMatchObject({
		id: actual.id,
		time: actual.time / 120000,
		value: 2,
	});
	expect(
		(
			await tool("upsert_keyframe").execute({
				...args,
				elementId: "title",
				time: 0,
				value: 2,
			})
		).success,
	).toBe(false);
	const id = key(result).id;
	expect(
		(await tool("move_keyframe").execute({ ...args, keyframeId: id, time: 1 }))
			.success,
	).toBe(true);
	const curved = await tool("update_keyframe_curve").execute({
		...args,
		keyframeId: id,
		componentKey: "value",
		patch: { tangentMode: "broken", rightHandle: { dt: 0.25, dv: 0.1 } },
	});
	expect(curved.success).toBe(true);
	const current = scene().tracks.main.elements[0];
	if (current.type !== "video" || current.retime?.mode !== "curve")
		throw new Error("Missing real speed curve");
	expect(
		current.retime.points.find((point) => point.id === id)?.rightHandle?.dt,
	).toBe(mt(0.5));
	expect(
		(await tool("remove_keyframe").execute({ ...args, keyframeId: id }))
			.success,
	).toBe(true);
	expect(
		getElementKeyframes({ element: scene().tracks.main.elements[0] }),
	).toEqual([]);
});

test("curve and move reject nonexistent keys, wrong components and invalid handle units before history", async () => {
	const { tool, history } = await fixture();
	const args = { elementId: "clip", propertyPath: "opacity" };
	const written = await tool("upsert_keyframe").execute({
		...args,
		time: 0,
		value: 0.5,
	});
	const ref = { ...args, keyframeId: key(written).id, componentKey: "value" };
	for (const patch of [
		{ rightHandle: { dt: Number.NaN, dv: 1 } },
		{ leftHandle: { dt: 0.25, dv: 1 } },
		{ rightHandle: { dt: -0.25, dv: 1 } },
		{ rightHandle: { dt: 0.25, dv: Number.POSITIVE_INFINITY } },
	]) {
		expect(
			(await tool("update_keyframe_curve").execute({ ...ref, patch })).success,
		).toBe(false);
	}
	expect(
		(
			await tool("update_keyframe_curve").execute({
				...ref,
				componentKey: "r",
				patch: { tangentMode: "flat" },
			})
		).success,
	).toBe(false);
	expect(
		(
			await tool("move_keyframe").execute({
				...ref,
				keyframeId: "absent",
				time: 1,
			})
		).success,
	).toBe(false);
	expect(
		(await tool("move_keyframe").execute({ ...ref, time: Number.NaN })).success,
	).toBe(false);
	expect(history).toHaveLength(1);
});

test("registered boolean and string channels roundtrip with hold and reject scalar curves", async () => {
	const original = elementParamRegistry.get("video");
	elementParamRegistry.register("video", [
		...original,
		{ key: "test.enabled", label: "Enabled", type: "boolean", default: false },
		{
			key: "test.mode",
			label: "Mode",
			type: "select",
			default: "a",
			options: [
				{ label: "A", value: "a" },
				{ label: "B", value: "b" },
			],
		},
	]);
	try {
		const { tool } = await fixture();
		for (const [propertyPath, value] of [
			["test.enabled", true],
			["test.mode", "b"],
		] as const) {
			const args = { elementId: "clip", propertyPath };
			const result = await tool("upsert_keyframe").execute({
				...args,
				time: 0.5,
				value,
			});
			expect(result.success).toBe(true);
			expect(key(result)).toMatchObject({ value, interpolation: "hold" });
			expect(
				object((await tool("get_keyframes").execute(args)).data).keyframes,
			).toMatchObject([{ value, time: 0.5 }]);
			expect(
				(
					await tool("update_keyframe_curve").execute({
						...args,
						keyframeId: key(result).id,
						componentKey: "value",
						patch: { tangentMode: "flat" },
					})
				).success,
			).toBe(false);
			expect(
				(
					await tool("remove_keyframe").execute({
						...args,
						keyframeId: key(result).id,
					})
				).success,
			).toBe(true);
		}
	} finally {
		elementParamRegistry.register("video", original);
	}
});

test("timeline context exposes mask/effect IDs and a compact keyframe query entry", async () => {
	const { tool, ctx } = await fixture((scene) => {
		const clip = scene.tracks.main.elements[0];
		if (clip.type !== "video") throw new Error("Missing video fixture");
		clip.effects = [effect({ id: "fx" })];
	});
	await tool("upsert_keyframe").execute({
		elementId: "clip",
		propertyPath: "masks.mask.params.centerX",
		time: 0.5,
		value: 0.25,
	});
	const context = ctx.buildTimelineContext();
	expect(context).toContain("mask:rectangle");
	expect(context).toContain("fx:blur");
	expect(context).toContain("animation=1 paths");
	expect(context).toContain("get_keyframes(elementId=clip)");
});

test("local time accepts the exact duration boundary and rejects sub-tick negative or overflow input", async () => {
	const { tool, scene } = await fixture((scene) => {
		scene.tracks.main.elements[0].duration = mt(1 / 120000);
	});
	const args = { elementId: "clip", propertyPath: "opacity", value: 0.5 };
	const written = await tool("upsert_keyframe").execute({
		...args,
		time: 1 / 120000,
	});
	expect(written.success).toBe(true);
	expect(key(written).time).toBe(1 / 120000);
	const queried = await tool("get_keyframes").execute({
		elementId: "clip",
		propertyPath: "opacity",
	});
	expect(object(queried.data).keyframes).toMatchObject([{ time: 1 / 120000 }]);
	expect(
		getElementKeyframes({ element: scene().tracks.main.elements[0] })[0].time,
	).toBe(mt(1 / 120000));
	expect(
		(await tool("upsert_keyframe").execute({ ...args, time: 1.1 / 120000 }))
			.success,
	).toBe(false);
	expect(
		(await tool("upsert_keyframe").execute({ ...args, time: -0.1 / 120000 }))
			.success,
	).toBe(false);
});

test("same-time batch writes return the persisted shared ID with last-write value", async () => {
	const { tool, scene } = await fixture();
	const common = { elementId: "clip", propertyPath: "opacity", time: 0.5 };
	const result = await tool("batch_keyframes").execute({
		keyframes: [
			{ ...common, value: 0.2 },
			{ ...common, value: 0.8 },
		],
	});
	const results = object(result.data).results as Record<string, unknown>[];
	const actual = getElementKeyframes({
		element: scene().tracks.main.elements[0],
	})[0];
	expect(actual.value).toBe(0.8);
	for (const entry of results) {
		expect(entry.success).toBe(true);
		expect(object(entry.keyframe)).toMatchObject({
			id: actual.id,
			value: actual.value,
		});
	}
});

test("ordinary move refuses occupied destinations without hiding either persisted key", async () => {
	const { tool, history, scene } = await fixture();
	const args = { elementId: "clip", propertyPath: "opacity" };
	const first = await tool("upsert_keyframe").execute({
		...args,
		time: 0,
		value: 0.2,
	});
	await tool("upsert_keyframe").execute({ ...args, time: 1, value: 0.8 });
	expect(
		(
			await tool("move_keyframe").execute({
				...args,
				keyframeId: key(first).id,
				time: 1,
			})
		).success,
	).toBe(false);
	expect(history).toHaveLength(2);
	expect(
		getElementKeyframes({ element: scene().tracks.main.elements[0] }).map(
			(frame) => frame.time,
		),
	).toEqual([mt(0), mt(1)]);
});

test("ordinary endpoint handles and malformed removal IDs fail without a history entry", async () => {
	const { tool, history } = await fixture();
	const args = { elementId: "clip", propertyPath: "opacity" };
	const written = await tool("upsert_keyframe").execute({
		...args,
		time: 0,
		value: 0.5,
	});
	const ref = { ...args, keyframeId: key(written).id, componentKey: "value" };
	for (const patch of [
		{ leftHandle: { dt: -0.25, dv: 0.1 } },
		{ rightHandle: { dt: 0.25, dv: 0.1 } },
	]) {
		expect(
			(await tool("update_keyframe_curve").execute({ ...ref, patch })).success,
		).toBe(false);
	}
	for (const elementId of [null, 123, undefined]) {
		expect(
			(await tool("remove_keyframe").execute({ ...ref, elementId })).success,
		).toBe(false);
	}
	expect(history).toHaveLength(1);
});

test("one-tick scalar handles roundtrip without display-time rounding", async () => {
	const { tool } = await fixture();
	const args = { elementId: "clip", propertyPath: "opacity" };
	const written = await tool("upsert_keyframe").execute({
		...args,
		time: 0,
		value: 0.2,
	});
	await tool("upsert_keyframe").execute({ ...args, time: 1, value: 0.8 });
	const curved = await tool("update_keyframe_curve").execute({
		...args,
		keyframeId: key(written).id,
		componentKey: "value",
		patch: { tangentMode: "broken", rightHandle: { dt: 1 / 120000, dv: 0.1 } },
	});
	expect(curved.success).toBe(true);
	expect(key(curved).components).toMatchObject([
		{ rightHandle: { dt: 1 / 120000, dv: 0.1 } },
	]);
});

test("batch rejects every write for an element mixing speed and ordinary keys before duration clamping", async () => {
	const { tool, history, scene } = await fixture();
	const result = await tool("batch_keyframes").execute({
		keyframes: [
			{ elementId: "clip", propertyPath: "retime.speed", time: 0, value: 2 },
			{ elementId: "clip", propertyPath: "opacity", time: 4, value: 0.2 },
			{ elementId: "Video", propertyPath: "opacity", time: 5, value: 0.8 },
		],
	});
	expect(result.success).toBe(false);
	const results = object(result.data).results as Record<string, unknown>[];
	expect(results).toHaveLength(3);
	for (const entry of results) {
		expect(entry.success).toBe(false);
		expect(String(entry.message)).toContain("retime.speed");
		expect(entry).not.toHaveProperty("keyframe");
	}
	expect(history).toHaveLength(0);
	expect(scene().tracks.main.elements[0].duration).toBe(mt(5));
	expect(
		getElementKeyframes({ element: scene().tracks.main.elements[0] }),
	).toEqual([]);
});

test("batch rejects multiple speed writes on one element while preserving other elements in one command", async () => {
	const { tool, history, scene, ctx, command } = await fixture();
	const result = await tool("batch_keyframes").execute({
		keyframes: [
			{ elementId: "clip", propertyPath: "retime.speed", time: 0, value: 2 },
			{ elementId: "clip", propertyPath: "retime.speed", time: 4, value: 0.5 },
			{ elementId: "title", propertyPath: "opacity", time: 1, value: 0.5 },
		],
	});
	expect(result.success).toBe(true);
	const results = object(result.data).results as Record<string, unknown>[];
	expect(results.map((entry) => entry.success)).toEqual([false, false, true]);
	expect(scene().tracks.main.elements[0].duration).toBe(mt(5));
	expect(
		getElementKeyframes({ element: scene().tracks.main.elements[0] }),
	).toEqual([]);
	const title = ctx.resolve.element("title");
	if (!title) throw new Error("Missing title fixture");
	const actual = getElementKeyframes({ element: title.element })[0];
	expect(object(results[2].keyframe)).toMatchObject({
		id: actual.id,
		time: 1,
		value: 0.5,
	});
	expect(history).toHaveLength(1);
	await command.undo();
	const restoredTitle = ctx.resolve.element("title");
	if (!restoredTitle) throw new Error("Missing restored title fixture");
	expect(getElementKeyframes({ element: restoredTitle.element })).toEqual([]);
});

test("batch permits one speed write when other valid writes belong to a different element", async () => {
	const { tool, history, scene } = await fixture();
	const result = await tool("batch_keyframes").execute({
		keyframes: [
			{ elementId: "clip", propertyPath: "retime.speed", time: 0, value: 2 },
			{ elementId: "title", propertyPath: "opacity", time: 1, value: 0.5 },
		],
	});
	expect(result.success).toBe(true);
	const results = object(result.data).results as Record<string, unknown>[];
	expect(results.map((entry) => entry.success)).toEqual([true, true]);
	expect(scene().tracks.main.elements[0].duration).toBe(mt(2.5));
	expect(history).toHaveLength(1);
});
