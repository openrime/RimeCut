import { test, expect } from "bun:test";
import {
	createInMemoryEngine,
	type ProjectDocument,
} from "@rimecut/api/headless/host";
import {
	createHeadlessProjectAdapter,
	withHeadlessCommandCapture,
} from "../headless-project-adapter";
import type { TScene } from "@/lib/timeline";
import { projectToHeadlessDocument } from "@/lib/headless/project-document-adapter";
import type { TProject } from "@/lib/project/types";
import { ZERO_MEDIA_TIME } from "@/lib/wasm/media-time";

const seed: ProjectDocument = {
	projectId: "prj-adapter",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "adapter",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "web", appVersion: "0.4.0" },
	},
	providers: {},
	timeline: {
		durationMicroseconds: 1,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48000,
		channels: 2,
	},
	media: [],
	scenes: [],
};

test("settings subscription accumulates rapid FPS and render changes until the latest snapshot settles", async () => {
	const session = await createInMemoryEngine().openSession({ document: seed });
	const originalSnapshot = session.snapshot.bind(session);
	const releases: Array<() => void> = [];
	session.snapshot = async () => {
		await new Promise<void>((resolve) => releases.push(resolve));
		return originalSnapshot();
	};
	const adapter = createHeadlessProjectAdapter(session);
	const projections: unknown[] = [];
	const unsubscribeSettings = adapter.subscribeSettings;
	if (!unsubscribeSettings) throw new Error("settings projection unavailable");
	const unsubscribe = unsubscribeSettings((projection) =>
		projections.push(projection),
	);
	await adapter.updateSettings({
		frameRateNumerator: 60,
		frameRateDenominator: 1,
	});
	await adapter.updateSettings({
		width: 1280,
		height: 720,
		background: { type: "color", color: "#123456" },
	});
	expect(projections).toEqual([]);
	for (const release of releases.reverse()) release();
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
	const document = await originalSnapshot();
	expect(projections).toEqual([
		{
			projectId: document.projectId,
			fps: {
				numerator: document.timeline.frameRateNumerator,
				denominator: document.timeline.frameRateDenominator,
			},
			renderSettings: document.renderSettings,
		},
	]);
	expect(document.timeline.frameRateNumerator).toBe(60);
	expect(document.renderSettings?.width).toBe(1280);
	unsubscribe();
});

test("capture reports actual committed command identity and revision chain", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const capture = await withHeadlessCommandCapture(session, (origin) =>
		origin(() =>
			adapter.setProvider("runtime.media.codec/v1", {
				providerId: "org.rimecut.web-codec",
				capabilityVersion: "v1",
			}),
		),
	);
	expect(capture.value.status).toBe("applied");
	expect(capture.commits).toHaveLength(1);
	expect(capture.commits[0]).toMatchObject({
		commandId: "ui-0-1",
		before: 0,
		after: 1,
	});
});

test("unowned UI commits during an async scope are not captured", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	const capture = withHeadlessCommandCapture(session, async () => {
		await wait;
		return "agent";
	});
	const uiResult = await adapter.setProvider("runtime.media.codec/v1", {
		providerId: "org.rimecut.web-codec",
		capabilityVersion: "v1",
	});
	release();
	const result = await capture;
	expect(uiResult.status).toBe("applied");
	expect(result.commits).toHaveLength(0);
	expect(result.ambiguous).toBe(false);
});
test("same synchronous tool scope captures a complete multi-command chain", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const capture = await withHeadlessCommandCapture(session, async (origin) => {
		const first = origin(() =>
			adapter.setProvider("runtime.media.codec/v1", {
				providerId: "org.rimecut.web-codec",
				capabilityVersion: "v1",
			}),
		);
		await first;
		const second = origin(() =>
			adapter.setProvider("compute.gyro.fusion/v1", {
				providerId: "org.rimecut.gyro",
				capabilityVersion: "v1",
			}),
		);
		return Promise.all([first, second]);
	});
	expect(
		capture.commits.map((commit) => [commit.before, commit.after]),
	).toEqual([
		[0, 1],
		[1, 2],
	]);
});

test("adapter dispatches provider selections through session commands only", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const first = await adapter.setProvider("runtime.media.codec/v1", {
		providerId: "org.rimecut.web-codec",
		capabilityVersion: "v1",
	});
	expect(first.status).toBe("applied");
	if (first.status !== "applied") return;
	expect(first.document.providers["runtime.media.codec/v1"].providerId).toBe(
		"org.rimecut.web-codec",
	);
	const cleared = await adapter.clearProvider("runtime.media.codec/v1");
	expect(cleared.status).toBe("applied");
	if (cleared.status !== "applied") return;
	expect(cleared.document.providers["runtime.media.codec/v1"]).toBeUndefined();
});

test("preexisting queued commits remain outside the agent chain", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const queuedUi = adapter.setProvider("runtime.media.codec/v1", {
		providerId: "org.rimecut.web-codec",
		capabilityVersion: "v1",
	});
	const capture = await withHeadlessCommandCapture(session, (origin) =>
		origin(() =>
			adapter.setProvider("compute.gyro.fusion/v1", {
				providerId: "org.rimecut.gyro",
				capabilityVersion: "v1",
			}),
		),
	);
	await queuedUi;
	expect(capture.value.status).toBe("failed");
	expect(capture.commits).toEqual([]);
	expect(session.describe().revision.counter).toBe(1);
});

test("adapter respects revision progression when firing subsequent commands", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	await adapter.setProvider("runtime.media.codec/v1", {
		providerId: "org.rimecut.web-codec",
		capabilityVersion: "v1",
	});
	const followUp = await adapter.setProvider("compute.gyro.fusion/v1", {
		providerId: "org.rimecut.gyro",
		capabilityVersion: "v1",
	});
	expect(followUp.status).toBe("applied");
	if (followUp.status !== "applied") return;
	expect(followUp.nextRevision.counter).toBe(2);
});

test("adapter serializes concurrent project commands against fresh revisions", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const [first, second] = await Promise.all([
		adapter.setProvider("runtime.media.codec/v1", {
			providerId: "org.rimecut.web-codec",
			capabilityVersion: "v1",
		}),
		adapter.setProvider("compute.gyro.fusion/v1", {
			providerId: "org.rimecut.gyro",
			capabilityVersion: "v1",
		}),
	]);
	expect(first.status).toBe("applied");
	expect(second.status).toBe("applied");
	if (second.status !== "applied") return;
	expect(second.nextRevision.counter).toBe(2);
});

test("adapter publishes the authoritative provider lock after provider-changed", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const observed: Array<
		Record<string, { providerId: string; capabilityVersion: string }>
	> = [];
	const unsubscribe = adapter.subscribeProviders((providers) => {
		observed.push(providers);
	});
	await adapter.setProvider("runtime.media.codec/v1", {
		providerId: "org.rimecut.web-codec",
		capabilityVersion: "v1",
	});
	expect(observed).toEqual([
		{
			"runtime.media.codec/v1": {
				providerId: "org.rimecut.web-codec",
				capabilityVersion: "v1",
			},
		},
	]);
	unsubscribe();
	await adapter.setProvider("compute.gyro.fusion/v1", {
		providerId: "org.rimecut.gyro",
		capabilityVersion: "v1",
	});
	expect(observed).toHaveLength(1);
});

test("adapter upserts portable scene metadata without pixel matrices", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const scene = {
		id: "scene-1",
		name: "Scene 1",
		isMain: false,
		order: 1,
		tracks: {
			main: { id: "main", name: "Main", type: "video", elements: [] },
			video: [],
			text: [],
			audio: [],
			graphic: [],
			effect: [],
		},
		bookmarks: [],
		createdAt: new Date(0),
		updatedAt: new Date(0),
	} as never;
	const result = await adapter.upsertScene(scene);
	expect(result.status).toBe("applied");
	if (result.status !== "applied") return;
	expect(result.document.scenes[0]?.sceneId).toBe("scene-1");
	expect(JSON.stringify(result.document.scenes[0])).not.toContain("pixels");
});
test("legacy scene Dates serialize as ISO JSON before portable hashing", async () => {
	const scene = {
		id: "scene-date-json",
		name: "Date JSON",
		isMain: false,
		tracks: {
			main: { id: "main", name: "Main", type: "video", elements: [] },
			overlay: [],
			audio: [],
		},
		bookmarks: [],
		createdAt: new Date("2024-01-02T03:04:05.000Z"),
		updatedAt: new Date("2024-02-03T04:05:06.000Z"),
	} as unknown as TScene;
	const jsonScene = JSON.parse(JSON.stringify(scene));
	const dateSession = await createInMemoryEngine().openSession({
		document: seed,
	});
	const dateAdapter = createHeadlessProjectAdapter(dateSession);
	const dateResult = await dateAdapter.upsertScene(scene);
	expect(dateResult.status).toBe("applied");
	if (dateResult.status !== "applied") return;
	expect(dateResult.document.scenes[0]?.payload).toMatchObject({
		createdAt: "2024-01-02T03:04:05.000Z",
		updatedAt: "2024-02-03T04:05:06.000Z",
	});
	const jsonSession = await createInMemoryEngine().openSession({
		document: seed,
	});
	const jsonResult = await createHeadlessProjectAdapter(
		jsonSession,
	).upsertScene(jsonScene as TScene);
	expect(jsonResult.status).toBe("applied");
	if (jsonResult.status !== "applied") return;
	expect(dateResult.document.scenes[0]?.payloadHash).toBe(
		jsonResult.document.scenes[0]?.payloadHash,
	);
});

test("scene payload preserves the canonical saved bundle and order-independent hash", async () => {
	const scene = {
		id: "scene-bundle",
		name: "Saved bundle",
		isMain: true,
		createdAt: new Date("2024-01-02T03:04:05.000Z"),
		updatedAt: new Date("2024-02-03T04:05:06.000Z"),
		customBundleField: { z: 1, a: "preserve-me" },
		tracks: {
			main: { id: "main", name: "Main", type: "video", elements: [] },
			overlay: [],
			audio: [],
		},
		bookmarks: [],
	} as unknown as TScene;
	const canonicalScene = JSON.parse(JSON.stringify(scene));
	const reorderedScene = Object.fromEntries(
		Object.entries(canonicalScene).reverse(),
	) as unknown as TScene;
	const firstSession = await createInMemoryEngine().openSession({
		document: seed,
	});
	const first =
		await createHeadlessProjectAdapter(firstSession).upsertScene(scene);
	const secondSession = await createInMemoryEngine().openSession({
		document: seed,
	});
	const second =
		await createHeadlessProjectAdapter(secondSession).upsertScene(
			reorderedScene,
		);
	expect(first.status).toBe("applied");
	expect(second.status).toBe("applied");
	if (first.status !== "applied" || second.status !== "applied") return;
	expect(first.document.scenes[0]?.payload).toEqual(canonicalScene);
	expect(first.document.scenes[0]?.payloadHash).toBe(
		second.document.scenes[0]?.payloadHash,
	);
});

test("adapter stores template clips without their embedded poster data", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const templateClip = {
		type: "template-clip",
		templateMeta: {
			name: "Saved template",
			thumbnail: "data:image/jpeg;base64,poster",
		},
		templateScene: {
			id: "template-scene",
			tracks: { main: { elements: [] }, overlay: [] },
		},
	};

	const scene = {
		id: "scene-template-clip",
		name: "Scene with template clip",
		isMain: true,
		tracks: {
			main: {
				id: "main",
				name: "Main",
				type: "video",
				elements: [templateClip],
			},
		},
		bookmarks: [],
		createdAt: new Date(0),
		updatedAt: new Date(0),
	} as never;

	const result = await adapter.upsertScene(scene);

	expect(result.status).toBe("applied");
	if (result.status !== "applied") return;
	expect(JSON.stringify(result.document.scenes[0]?.payload)).not.toContain(
		"data:image/jpeg;base64,poster",
	);
	expect(templateClip.templateMeta.thumbnail).toBe(
		"data:image/jpeg;base64,poster",
	);
});

test("adapter commits portable media catalog commands", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const imported = await adapter.importMedia({
		mediaId: "media-1",
		descriptorVersion: 1,
		metadata: { name: "clip.mp4", type: "video", size: 1024 },
	});
	expect(imported.status).toBe("applied");
	if (imported.status !== "applied") return;
	expect(imported.document.media?.[0]?.mediaId).toBe("media-1");
	const removed = await adapter.removeMedia("media-1");
	expect(removed.status).toBe("applied");
	if (removed.status !== "applied") return;
	expect(removed.document.media).toEqual([]);
});

test("adapter rejects scene payloads containing embedded pixel data", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const scene = {
		id: "scene-pixels",
		name: "Bad Scene",
		isMain: false,
		tracks: { pixels: [0, 1, 2, 3] },
		bookmarks: [],
		createdAt: new Date(0),
		updatedAt: new Date(0),
	} as never;
	expect(() => adapter.upsertScene(scene)).toThrow(
		"pixel field cannot cross HeadlessSession: pixels",
	);
});

test("adapter publishes idempotent scene patches from session events", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const patches: string[] = [];
	const unsubscribe = adapter.subscribeScenePatches((patch) => {
		patches.push(patch.kind);
	});
	const scene = {
		id: "scene-events",
		name: "Scene Events",
		isMain: false,
		tracks: {
			main: { id: "main", name: "Main", type: "video", elements: [] },
			video: [],
			text: [],
			audio: [],
			graphic: [],
			effect: [],
		},
		bookmarks: [],
		createdAt: new Date(0),
		updatedAt: new Date(0),
	} as never;
	await adapter.upsertScene(scene);
	await adapter.removeScene("scene-events");
	expect(patches).toEqual(["document", "document"]);
	unsubscribe();
});

test("initial document export keeps missing options absent and explicit nullable options intact", async () => {
	const project: TProject = {
		metadata: {
			id: "export-settings",
			name: "Export",
			duration: ZERO_MEDIA_TIME,
			createdAt: new Date(0),
			updatedAt: new Date(0),
		},
		scenes: [],
		currentSceneId: "",
		version: 1,
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 1920, height: 1080 },
			background: { type: "color", color: "#000000" },
		},
	};
	const missing = await projectToHeadlessDocument(project, "web");
	expect(missing.renderSettings).toEqual({
		width: 1920,
		height: 1080,
		background: { type: "color", color: "#000000" },
	});
	project.settings = {
		...project.settings,
		canvasSizeMode: "custom",
		lastCustomCanvasSize: null,
		originalCanvasSize: null,
		extensions: { plugin: { enabled: true, values: [null, 3, "x"] } },
	};
	const explicit = await projectToHeadlessDocument(project, "web");
	expect(explicit.renderSettings).toEqual({
		width: 1920,
		height: 1080,
		background: { type: "color", color: "#000000" },
		canvasSizeMode: "custom",
		lastCustomCanvasSize: null,
		originalCanvasSize: null,
		extensions: { plugin: { enabled: true, values: [null, 3, "x"] } },
	});
	const session = await createInMemoryEngine().openSession({
		document: explicit,
	});
	try {
		await createHeadlessProjectAdapter(session).updateSettings({
			frameRateNumerator: 24,
		});
		expect((await session.snapshot()).renderSettings).toEqual({
			width: 1920,
			height: 1080,
			background: { type: "color", color: "#000000" },
			canvasSizeMode: "custom",
			lastCustomCanvasSize: null,
			originalCanvasSize: null,
			extensions: { plugin: { enabled: true, values: [null, 3, "x"] } },
		});
	} finally {
		await session.dispose();
	}
});

test("scene snapshots cannot publish out of order or after detachment", async () => {
	const session = await createInMemoryEngine().openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	const originalSnapshot = session.snapshot.bind(session);
	const releases: Array<() => void> = [];
	session.snapshot = async () => {
		const document = await originalSnapshot();
		await new Promise<void>((resolve) => releases.push(resolve));
		return document;
	};
	const projections: unknown[] = [];
	const unsubscribe = adapter.subscribeScenePatches((patch) =>
		projections.push(patch),
	);
	const commit = (sceneId: string) =>
		session.apply({
			kind: "project.upsert-scene",
			commandId: sceneId,
			expectedRevision: session.describe().revision.counter,
			payload: {
				sceneId,
				ownerFeatureId: "other.owner",
				payloadSchemaVersion: 1,
				payloadHash: "0".repeat(64),
				scenePayload: { opaque: true },
			},
		});
	expect((await commit("opaque-1")).status).toBe("applied");
	expect((await commit("opaque-2")).status).toBe("applied");
	const releaseSecond = releases[1];
	if (!releaseSecond) throw new Error("second snapshot pending");
	releaseSecond();
	await Promise.resolve();
	await Promise.resolve();
	const releaseFirst = releases[0];
	if (!releaseFirst) throw new Error("first snapshot pending");
	releaseFirst();
	await Promise.resolve();
	await Promise.resolve();
	expect(projections).toEqual([
		// Content-only scene patches must not request UI navigation.
		{ kind: "document", scenes: [] },
	]);
	expect((await commit("opaque-3")).status).toBe("applied");
	unsubscribe();
	const releaseThird = releases[2];
	if (!releaseThird) throw new Error("third snapshot pending");
	releaseThird();
	await Promise.resolve();
	await Promise.resolve();
	expect(projections).toHaveLength(1);
	await session.dispose();
});
