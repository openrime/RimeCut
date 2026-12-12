import { afterEach, expect, spyOn, test } from "bun:test";
import { EditorCore } from "@/core";
import type { TProject } from "@/lib/project/types";
import * as preparation from "@/lib/pixelmask/prepare";
import {
	acquireEditorOperationLock,
	isEditorOperationLocked,
} from "@/lib/editor-operation-lock";
import { CanvasRenderer } from "@/services/renderer/canvas-renderer";
import { ticks } from "@/test-utils/factories";
import { RendererManager } from "../renderer-manager";

const project: TProject = {
	metadata: {
		id: "project",
		name: "Snapshot",
		duration: ticks(120000),
		createdAt: new Date(0),
		updatedAt: new Date(0),
	},
	scenes: [],
	currentSceneId: "scene",
	version: 1,
	settings: {
		fps: { numerator: 30, denominator: 1 },
		canvasSize: { width: 16, height: 16 },
		background: { type: "color", color: "#000000" },
	},
};
const restore: Array<() => void> = [];
afterEach(() => {
	for (const reset of restore.splice(0).reverse()) reset();
});

test("preview tree shares immutable inputs across playhead changes but replaces revised content", () => {
	const { manager } = setup();
	const core = EditorCore.getInstance();
	const first = manager.getPreviewRenderTree();
	const playhead = spyOn(core.playback, "getCurrentTime").mockReturnValue(
		ticks(4000),
	);
	const overrides = spyOn(
		core.timeline,
		"getPanoramaPreviewOverrides",
	).mockReturnValue(new Map([["clip", { pan: 12 }]]));
	restore.push(
		() => playhead.mockRestore(),
		() => overrides.mockRestore(),
	);
	const revised = manager.getPreviewRenderTree();
	expect(revised).not.toBe(first);
	expect(revised?.params.panoramaPreviewOverrides?.get("clip")).toEqual({
		pan: 12,
	});
	playhead.mockReturnValue(ticks(8000));
	expect(manager.getPreviewRenderTree()).toBe(revised);
	overrides.mockReturnValue(new Map([["clip", { pan: 24 }]]));
	expect(manager.getPreviewRenderTree()).not.toBe(revised);
	expect(revised?.params.panoramaPreviewOverrides?.get("clip")).toEqual({
		pan: 12,
	});
});

test("project identity and settings invalidate shared preview inputs independently of timeline edits", () => {
	const { manager, core } = setup();
	const active = spyOn(core.project, "getActiveOrNull").mockReturnValue(
		project,
	);
	restore.push(() => active.mockRestore());
	let previous = manager.getPreviewRenderTree();
	for (const next of [
		{ ...project, metadata: { ...project.metadata, id: "another-project" } },
		{
			...project,
			settings: { ...project.settings, canvasSize: { width: 32, height: 16 } },
		},
		{
			...project,
			settings: {
				...project.settings,
				background: { type: "color" as const, color: "#ffffff" },
			},
		},
	]) {
		active.mockReturnValue(next);
		const tree = manager.getPreviewRenderTree();
		expect(tree).not.toBe(previous);
		expect(tree?.params.projectId).toBe(next.metadata.id);
		expect(tree?.params.background).toEqual(next.settings.background);
		previous = tree;
	}
});

function setup() {
	const core = EditorCore.getInstance();
	const spies = [
		spyOn(core.project, "getActive").mockReturnValue(project),
		spyOn(core.project, "getActiveOrNull").mockReturnValue(project),
		spyOn(core.timeline, "getTotalDuration").mockReturnValue(ticks(120000)),
		spyOn(core.timeline, "getLastFrameTime").mockReturnValue(ticks(116000)),
		spyOn(core.timeline, "getPreviewTracks").mockReturnValue({
			main: {
				id: "main",
				type: "video",
				name: "Main",
				elements: [],
				muted: false,
				hidden: false,
			},
			overlay: [],
			audio: [],
		}),
		spyOn(core.playback, "getCurrentTime").mockReturnValue(ticks(0)),
		spyOn(core.scenes, "getVersion").mockReturnValue(0),
		spyOn(core.timeline, "getVersion").mockReturnValue(0),
	];
	restore.push(...spies.map((spy) => () => spy.mockRestore()));
	const manager = new RendererManager(core);

	const previousDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	let encode: BlobCallback | undefined;
	const encoding = Promise.withResolvers<void>();
	const canvas = {
		width: 0,
		height: 0,
		getContext: () => ({}),
		toBlob: (callback: BlobCallback) => {
			encode = callback;
			encoding.resolve();
		},
	};
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { createElement: () => canvas },
	});
	restore.push(() => {
		if (previousDocument)
			Object.defineProperty(globalThis, "document", previousDocument);
		else Reflect.deleteProperty(globalThis, "document");
	});
	return {
		manager,
		core,
		encoding: encoding.promise,
		finishEncoding: () => encode?.(null),
	};
}

test("snapshot retains the lease through preparation/render and releases before PNG encoding", async () => {
	const { manager, encoding, finishEncoding } = setup();
	const prepared = Promise.withResolvers<void>();
	const rendered = Promise.withResolvers<void>();
	const rendering = Promise.withResolvers<void>();
	const prepare = spyOn(
		preparation,
		"preparePixelMaskAssets",
	).mockImplementation(() => prepared.promise);
	const render = spyOn(
		CanvasRenderer.prototype,
		"renderToCanvasAsync",
	).mockImplementation(async () => {
		rendering.resolve();
		await rendered.promise;
	});
	restore.push(
		() => prepare.mockRestore(),
		() => render.mockRestore(),
	);
	const capture = manager.saveSnapshot();
	try {
		expect(isEditorOperationLocked()).toBe(true);
		prepared.resolve();
		await rendering.promise;
		expect(isEditorOperationLocked()).toBe(true);
		rendered.resolve();
		// createSnapshot enters toBlob only after capturePreviewFrame releases its lease.
		await encoding;
		expect(isEditorOperationLocked()).toBe(false);
		finishEncoding();
		expect((await capture).success).toBe(false);
	} finally {
		prepared.resolve();
		rendered.resolve();
		finishEncoding();
		await capture;
	}
});

test.each([
	"prepare",
	"render",
	"changed",
])("snapshot releases its lease after %s failure", async (phase) => {
	const { manager, core } = setup();
	const time = spyOn(core.playback, "getCurrentTime").mockReturnValue(ticks(0));
	restore.push(() => time.mockRestore());
	const prepare = spyOn(
		preparation,
		"preparePixelMaskAssets",
	).mockImplementation(async () => {
		if (phase === "prepare") throw new Error("prepare failed");
		if (phase === "changed") time.mockReturnValue(ticks(4000));
	});
	const render = spyOn(
		CanvasRenderer.prototype,
		"renderToCanvasAsync",
	).mockImplementation(async () => {
		throw new Error("render failed");
	});
	restore.push(
		() => prepare.mockRestore(),
		() => render.mockRestore(),
	);
	expect((await manager.capturePreviewFrame()).success).toBe(false);
	expect(isEditorOperationLocked()).toBe(false);
});

test("snapshot rejects media replacement during prepare even without a timeline revision", async () => {
	const { manager, core } = setup();
	const assets = spyOn(core.media, "getAssets").mockReturnValue([]);
	let rendered = false;
	const prepare = spyOn(
		preparation,
		"preparePixelMaskAssets",
	).mockImplementation(async () => {
		assets.mockReturnValue([]);
	});
	const render = spyOn(
		CanvasRenderer.prototype,
		"renderToCanvasAsync",
	).mockImplementation(async () => {
		rendered = true;
	});
	restore.push(
		() => assets.mockRestore(),
		() => prepare.mockRestore(),
		() => render.mockRestore(),
	);
	const result = await manager.capturePreviewFrame();
	expect(result.success).toBe(false);
	expect(rendered).toBe(false);
	expect(isEditorOperationLocked()).toBe(false);
});

test("snapshot refuses a foreign lease and releases its own lease on empty scene", async () => {
	const { manager } = setup();
	const release = acquireEditorOperationLock();
	try {
		expect((await manager.capturePreviewFrame()).success).toBe(false);
		expect(isEditorOperationLocked()).toBe(true);
	} finally {
		release();
	}
	const noProject = spyOn(
		EditorCore.getInstance().project,
		"getActiveOrNull",
	).mockReturnValue(null);
	restore.push(() => noProject.mockRestore());
	expect((await manager.capturePreviewFrame()).success).toBe(false);
	expect(isEditorOperationLocked()).toBe(false);
});
