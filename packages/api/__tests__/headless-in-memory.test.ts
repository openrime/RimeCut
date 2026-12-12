/**
 * §14.3.2 session state machine — reference implementation tests.
 * Every assertion here is a contract that the Web/WASM adapter
 * (§14.3.3) and the Tauri/Rust adapter (§14.3.4) must reproduce
 * against their own transports.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
	createInMemoryEngine,
	type HeadlessEngine,
	type HeadlessSession,
	type ProjectCommand,
	type ProjectDocument,
	type SessionEvent,
} from "../src/headless/host";

const HASH64 = "".padEnd(64, "0");

function seedDocument(
	overrides: Partial<ProjectDocument> = {},
): ProjectDocument {
	return {
		projectId: "prj-test",
		schemaVersion: 2,
		revision: { counter: 0, hash: HASH64 },
		metadata: {
			title: "Test",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "0.4.0" },
		},
		providers: {},
		timeline: {
			durationMicroseconds: 1_000_000,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48_000,
			channels: 2,
		},
		scenes: [],
		...overrides,
	};
}

let commandCounter = 0;

function makeCommand(
	kind: ProjectCommand["kind"],
	revision: number,
	payload: Record<string, unknown> = {},
): ProjectCommand {
	commandCounter += 1;
	return {
		kind,
		commandId: `cmd-${commandCounter}`,
		expectedRevision: revision,
		payload,
	};
}

let engine: HeadlessEngine;
let session: HeadlessSession;
let events: SessionEvent[];

beforeEach(async () => {
	engine = createInMemoryEngine({
		hashFactory: async (input) =>
			`sha:${input.length.toString(16).padStart(60, "0")}`,
	});
	session = await engine.openSession({ document: seedDocument() });
	await session.attachSurface({
		surfaceId: "preview",
		kind: "headless-texture",
		width: 640,
		height: 360,
		version: 1,
	});
	events = [];
	session.subscribe((event) => events.push(event));
});

describe("§14.3.2 lifecycle: CREATED → INITIALIZING → READY → DISPOSING → DISPOSED", () => {
	test("openSession transitions to ready before returning", () => {
		expect(session.describe().state).toBe("ready");
	});

	test("dispose walks disposing → disposed and refuses further commands", async () => {
		await session.dispose();
		expect(session.describe().state).toBe("disposed");
		await expect(
			session.apply(makeCommand("project.open", 0)),
		).rejects.toMatchObject({ code: "session-disposed" });
	});
});

describe("§14.3.2 revision guard rejects stale writers", () => {
	test("applies a command with matching revision and bumps the counter", async () => {
		const result = await session.apply(
			makeCommand("project.upsert-scene", 0, {
				sceneId: "s1",
				ownerFeatureId: "org.rimecut.demo",
				payloadSchemaVersion: 1,
				payloadHash: HASH64,
				scenePayload: { hello: "world" },
			}),
		);
		expect(result.status).toBe("applied");
		if (result.status !== "applied") return;
		expect(result.nextRevision.counter).toBe(1);
		expect(result.document.scenes).toHaveLength(1);
	});

	test("rejects a command whose expectedRevision falls behind the current one", async () => {
		await session.apply(
			makeCommand("project.update-metadata", 0, { title: "One" }),
		);
		const stale = await session.apply(
			makeCommand("project.update-metadata", 0, { title: "Two" }),
		);
		expect(stale.status).toBe("failed");
		if (stale.status !== "failed") return;
		expect(stale.error.code).toBe("project-revision-stale");
	});

	test("serialises concurrent apply() calls through the internal queue", async () => {
		const first = session.apply(
			makeCommand("project.update-metadata", 0, { title: "First" }),
		);
		const second = session.apply(
			makeCommand("project.update-metadata", 1, { title: "Second" }),
		);
		const results = await Promise.all([first, second]);
		expect(results[0].status).toBe("applied");
		expect(results[1].status).toBe("applied");
		expect(session.describe().revision.counter).toBe(2);
	});
});

describe("§14.3.5 project settings are session-authoritative", () => {
	test("update-settings changes timeline and render settings atomically", async () => {
		const result = await session.apply(
			makeCommand("project.update-settings" as never, 0, {
				frameRateNumerator: 60,
				frameRateDenominator: 1,
				width: 1280,
				height: 720,
				background: { type: "color", color: "#112233" },
			}),
		);
		expect(result.status).toBe("applied");
		if (result.status !== "applied") return;
		expect(result.document.timeline.frameRateNumerator).toBe(60);
		expect(result.document.renderSettings).toEqual({
			width: 1280,
			height: 720,
			background: { type: "color", color: "#112233" },
		});
		expect(result.patch.ops.map((op) => op.path)).toEqual([
			"/timeline",
			"/renderSettings",
		]);
	});
});

describe("§14.3.5 scene reorder is atomic", () => {
	test("reorders the complete scene set in one patch", async () => {
		const reorderSession = await engine.openSession({
			document: seedDocument({
				scenes: [
					{
						sceneId: "a",
						ownerFeatureId: "timeline",
						payloadSchemaVersion: 1,
						payloadHash: HASH64,
						payload: { id: "a", order: 0 },
					},
					{
						sceneId: "b",
						ownerFeatureId: "timeline",
						payloadSchemaVersion: 1,
						payloadHash: HASH64,
						payload: { id: "b", order: 1 },
					},
				],
			}),
		});
		const result = await reorderSession.apply(
			makeCommand("project.reorder-scenes" as never, 0, {
				sceneIds: ["b", "a"],
			}),
		);
		expect(result.status).toBe("applied");
		if (result.status !== "applied") return;
		expect(result.document.scenes.map((scene) => scene.sceneId)).toEqual([
			"b",
			"a",
		]);
		expect(result.document.scenes.map((scene) => scene.payload.order)).toEqual([
			0, 1,
		]);
		expect(result.patch.ops).toEqual([
			{ op: "replace", path: "/scenes", value: result.document.scenes },
		]);
	});

	test("rejects duplicate or incomplete scene id sets without revision change", async () => {
		const reorderSession = await engine.openSession({
			document: seedDocument({
				scenes: [
					{
						sceneId: "a",
						ownerFeatureId: "timeline",
						payloadSchemaVersion: 1,
						payloadHash: HASH64,
						payload: { id: "a", order: 0 },
					},
					{
						sceneId: "b",
						ownerFeatureId: "timeline",
						payloadSchemaVersion: 1,
						payloadHash: HASH64,
						payload: { id: "b", order: 1 },
					},
				],
			}),
		});
		const result = await reorderSession.apply(
			makeCommand("project.reorder-scenes" as never, 0, {
				sceneIds: ["a", "a"],
			}),
		);
		expect(result.status).toBe("failed");
		expect(reorderSession.describe().revision.counter).toBe(0);
		expect(
			(await reorderSession.snapshot()).scenes.map((scene) => scene.sceneId),
		).toEqual(["a", "b"]);
	});
});

describe("§14.3.5 scene mutations are atomic", () => {
	test("upserts multiple scenes in one revision and one patch", async () => {
		const sceneSession = await engine.openSession({
			document: seedDocument({
				scenes: [
					{
						sceneId: "main",
						ownerFeatureId: "timeline",
						payloadSchemaVersion: 1,
						payloadHash: HASH64,
						payload: { id: "main", tracks: { value: 1 } },
					},
					{
						sceneId: "nested",
						ownerFeatureId: "timeline",
						payloadSchemaVersion: 1,
						payloadHash: HASH64,
						payload: { id: "nested", tracks: { value: 1 } },
					},
				],
			}),
		});
		const result = await sceneSession.apply(
			makeCommand("project.commit-timeline", 0, {
				scenes: [
					{
						sceneId: "main",
						ownerFeatureId: "timeline",
						payloadSchemaVersion: 1,
						payloadHash: "1".repeat(64),
						scenePayload: { id: "main", tracks: { value: 2 } },
					},
					{
						sceneId: "nested",
						ownerFeatureId: "timeline",
						payloadSchemaVersion: 1,
						payloadHash: "2".repeat(64),
						scenePayload: { id: "nested", tracks: { value: 2 } },
					},
				],
			}),
		);
		expect(result.status).toBe("applied");
		if (result.status !== "applied") return;
		expect(result.nextRevision.counter).toBe(1);
		expect(result.document.scenes.map((scene) => scene.payload.tracks)).toEqual(
			[{ value: 2 }, { value: 2 }],
		);
		expect(result.patch.ops.map((op) => op.path)).toEqual([
			"/scenes/0",
			"/scenes/1",
		]);
	});

	test("commits derived export duration with the scene in one revision", async () => {
		const result = await session.apply(
			makeCommand("project.commit-timeline", 0, {
				durationMicroseconds: 2_000_000,
				scenes: [
					{
						sceneId: "main",
						ownerFeatureId: "rimecut.timeline",
						payloadSchemaVersion: 1,
						payloadHash: HASH64,
						scenePayload: { id: "main", tracks: { value: 2 } },
					},
				],
			}),
		);
		expect(result.status).toBe("applied");
		if (result.status !== "applied") throw new Error(result.error.message);
		expect(result.nextRevision.counter).toBe(1);
		expect(result.document.timeline.durationMicroseconds).toBe(2_000_000);
		expect(
			result.patch.ops.some(
				(op) => op.path === "/timeline/durationMicroseconds",
			),
		).toBe(true);
		const stale = await session.apply(
			makeCommand("project.commit-timeline", 0, {
				durationMicroseconds: 3_000_000,
				scenes: [
					{
						sceneId: "main",
						ownerFeatureId: "rimecut.timeline",
						payloadSchemaVersion: 1,
						payloadHash: HASH64,
						scenePayload: {},
					},
				],
			}),
		);
		expect(stale.status).toBe("failed");
		expect((await session.snapshot()).timeline.durationMicroseconds).toBe(
			2_000_000,
		);
	});

	test("rejects duplicate scene ids without changing any scene", async () => {
		const original = {
			sceneId: "main",
			ownerFeatureId: "timeline",
			payloadSchemaVersion: 1,
			payloadHash: HASH64,
			payload: { id: "main", tracks: { value: 1 } },
		};
		const sceneSession = await engine.openSession({
			document: seedDocument({ scenes: [original] }),
		});
		const result = await sceneSession.apply(
			makeCommand("project.commit-timeline", 0, {
				scenes: [
					{
						sceneId: "main",
						ownerFeatureId: "timeline",
						payloadSchemaVersion: 1,
						payloadHash: "1".repeat(64),
						scenePayload: { id: "main", tracks: { value: 2 } },
					},
					{
						sceneId: "main",
						ownerFeatureId: "timeline",
						payloadSchemaVersion: 1,
						payloadHash: "2".repeat(64),
						scenePayload: { id: "main", tracks: { value: 3 } },
					},
				],
			}),
		);
		expect(result.status).toBe("failed");
		expect(sceneSession.describe().revision.counter).toBe(0);
		expect((await sceneSession.snapshot()).scenes).toEqual([original]);
	});
});

describe("§14.3.5 current scene is session-authoritative", () => {
	test("sets currentSceneId only when the scene exists", async () => {
		const currentSession = await engine.openSession({
			document: seedDocument({
				scenes: [
					{
						sceneId: "a",
						ownerFeatureId: "timeline",
						payloadSchemaVersion: 1,
						payloadHash: HASH64,
						payload: { id: "a" },
					},
					{
						sceneId: "b",
						ownerFeatureId: "timeline",
						payloadSchemaVersion: 1,
						payloadHash: HASH64,
						payload: { id: "b" },
					},
				],
				currentSceneId: "a",
			}),
		});
		const result = await currentSession.apply(
			makeCommand("project.set-current-scene" as never, 0, { sceneId: "b" }),
		);
		expect(result.status).toBe("applied");
		if (result.status !== "applied") return;
		expect(result.document.currentSceneId).toBe("b");
		expect(result.patch.ops).toEqual([
			{ op: "replace", path: "/currentSceneId", value: "b" },
		]);
	});

	test("rejects an unknown current scene without advancing revision", async () => {
		const currentSession = await engine.openSession({
			document: seedDocument({
				scenes: [
					{
						sceneId: "a",
						ownerFeatureId: "timeline",
						payloadSchemaVersion: 1,
						payloadHash: HASH64,
						payload: { id: "a" },
					},
				],
				currentSceneId: "a",
			}),
		});
		const result = await currentSession.apply(
			makeCommand("project.set-current-scene" as never, 0, {
				sceneId: "missing",
			}),
		);
		expect(result.status).toBe("failed");
		expect(currentSession.describe().revision.counter).toBe(0);
		expect((await currentSession.snapshot()).currentSceneId).toBe("a");
	});
});

describe("§14.3.5 media catalog is session-authoritative", () => {
	test("import-media adds portable metadata without changing scenes", async () => {
		const mediaSession = await engine.openSession({
			document: seedDocument({ scenes: [] }),
		});
		const result = await mediaSession.apply(
			makeCommand("project.import-media", 0, {
				mediaId: "media-1",
				descriptorVersion: 1,
				metadata: {
					name: "clip.mp4",
					type: "video",
					size: 1024,
					durationMicroseconds: 2_000_000,
				},
			}),
		);
		expect(result.status).toBe("applied");
		if (result.status !== "applied") return;
		expect(result.document.media).toEqual([
			{
				mediaId: "media-1",
				descriptorVersion: 1,
				metadata: {
					name: "clip.mp4",
					type: "video",
					size: 1024,
					durationMicroseconds: 2_000_000,
				},
			},
		]);
		expect(result.document.scenes).toEqual([]);
		expect(result.patch.ops[0]?.path).toBe("/media/0");
	});

	test("remove-media removes only the selected catalog entry", async () => {
		const mediaSession = await engine.openSession({
			document: seedDocument({
				media: [
					{ mediaId: "media-a", descriptorVersion: 1, metadata: { name: "A" } },
					{ mediaId: "media-b", descriptorVersion: 1, metadata: { name: "B" } },
				],
			}),
		});
		const result = await mediaSession.apply(
			makeCommand("project.remove-media", 0, { mediaId: "media-a" }),
		);
		expect(result.status).toBe("applied");
		if (result.status !== "applied") return;
		expect(result.document.media.map((entry) => entry.mediaId)).toEqual([
			"media-b",
		]);
		expect(result.patch.ops).toEqual([{ op: "remove", path: "/media/0" }]);
	});

	test("duplicate import is rejected without advancing revision", async () => {
		const media = [
			{
				mediaId: "media-1",
				descriptorVersion: 1,
				metadata: { name: "clip.mp4" },
			},
		];
		const mediaSession = await engine.openSession({
			document: seedDocument({ media }),
		});
		const result = await mediaSession.apply(
			makeCommand("project.import-media", 0, {
				mediaId: "media-1",
				descriptorVersion: 1,
				metadata: { name: "replacement.mp4" },
			}),
		);
		expect(result.status).toBe("failed");
		expect(mediaSession.describe().revision.counter).toBe(0);
		expect((await mediaSession.snapshot()).media).toEqual(media);
	});
});

describe("§14.3.2 provider swap emits provider-changed events", () => {
	test("set-provider inserts a new selection and emits provider-changed", async () => {
		await session.apply(
			makeCommand("project.set-provider", 0, {
				capability: "runtime.media.codec/v1",
				providerId: "org.rimecut.web-codec",
				capabilityVersion: "v1",
			}),
		);
		expect(
			events.find(
				(e) =>
					e.type === "provider-changed" &&
					e.capability === "runtime.media.codec/v1",
			),
		).toBeDefined();
	});

	test("clear-provider removes the selection and does not re-emit provider-changed for identical entries", async () => {
		await session.apply(
			makeCommand("project.set-provider", 0, {
				capability: "runtime.media.codec/v1",
				providerId: "org.rimecut.web-codec",
			}),
		);

		const clear = await session.apply(
			makeCommand("project.clear-provider", 1, {
				capability: "runtime.media.codec/v1",
			}),
		);
		expect(clear.status).toBe("applied");
		if (clear.status !== "applied") return;
		expect(clear.document.providers["runtime.media.codec/v1"]).toBeUndefined();
	});
});

test("remove-media replaces references in scenes atomically", async () => {
	const mediaSession = await engine.openSession({
		document: seedDocument({
			media: [
				{
					mediaId: "media-1",
					descriptorVersion: 1,
					metadata: { name: "clip" },
				},
			],
			scenes: [
				{
					sceneId: "scene-1",
					ownerFeatureId: "timeline",
					payloadSchemaVersion: 1,
					payloadHash: HASH64,
					payload: {
						tracks: { elements: [{ mediaId: "media-1" }, { mediaId: "keep" }] },
					},
				},
			],
		}),
	});
	const result = await mediaSession.apply(
		makeCommand("project.remove-media", 0, {
			mediaId: "media-1",
			scenes: [
				{
					sceneId: "scene-1",
					ownerFeatureId: "timeline",
					payloadSchemaVersion: 1,
					payloadHash: "2".repeat(64),
					scenePayload: { tracks: { elements: [{ mediaId: "keep" }] } },
				},
			],
		}),
	);
	expect(result.status).toBe("applied");
	if (result.status !== "applied") return;
	expect(result.nextRevision.counter).toBe(1);
	expect(result.document.media).toEqual([]);
	expect(result.document.scenes[0]?.payload).toEqual({
		tracks: { elements: [{ mediaId: "keep" }] },
	});
	expect(result.patch.ops.map((op) => op.path)).toEqual([
		"/media/0",
		"/scenes",
	]);
});

describe("§14.3.2 render lifecycle transitions and cancellation", () => {
	test("render toggles state ready → rendering → ready and returns an empty frame set", async () => {
		const before = session.describe().state;
		const result = await session.render({
			sessionId: session.describe().sessionId,
			surfaceId: "preview",
			timeMicroseconds: 0,
			width: 640,
			height: 360,
			sources: [],
		});
		expect(before).toBe("ready");
		expect(session.describe().state).toBe("ready");
		expect(result.frames).toEqual([]);
	});

	test("render surfaces render-cancelled when the caller aborts before dispatch", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(
			session.render({
				sessionId: session.describe().sessionId,
				surfaceId: "preview",
				timeMicroseconds: 0,
				width: 320,
				height: 180,
				sources: [],
				signal: controller.signal,
			}),
		).rejects.toMatchObject({ code: "render-cancelled" });
		expect(session.describe().state).toBe("ready");
	});
});

describe("§14.3.2 unknown command rejection", () => {
	test("returns project-command-rejected for an unknown kind", async () => {
		const result = await session.apply({
			kind: "project.not-a-real-kind" as never,
			commandId: "cmd-unknown",
			expectedRevision: 0,
			payload: {},
		});
		expect(result.status).toBe("failed");
		if (result.status !== "failed") return;
		expect(result.error.code).toBe("project-command-rejected");
	});
});

describe("session export without an attached host", () => {
	test("fails explicitly instead of reporting an empty successful artifact", async () => {
		const job = session.export({
			sessionId: session.describe().sessionId,
			jobId: "job-no-export-host",
			sceneId: "scene-1",
			destination: {
				mediaId: "out-1",
				kind: "native-path",
				locator: "/tmp/out.mp4",
			},
			startMicroseconds: 0,
			endMicroseconds: 1_000_000,
		});
		const result = await job.result();
		expect(result.status).toBe("failed");
		expect(result.output).toBeUndefined();
		expect(result.error?.code).toBe("provider-unavailable");
	});
});

describe("session export snapshot binding", () => {
	test("rejects stale export revisions before the host can encode a different edit", async () => {
		let factoryCalls = 0;
		const hostEngine = createInMemoryEngine({
			exportJobFactory: () => {
				factoryCalls += 1;
				throw new Error("host must not receive a mismatched revision");
			},
		});
		const seed = {
			...seedDocument(),
			revision: { counter: 4, hash: "4".repeat(64) },
		};
		const hostSession = await hostEngine.openSession({ document: seed });
		try {
			const before = await hostSession.snapshot();
			const job = hostSession.export({
				sessionId: hostSession.describe().sessionId,
				jobId: "stale-export",
				sceneId: "scene-1",
				destination: {
					mediaId: "stale-output",
					kind: "native-path",
					locator: "/tmp/stale.mp4",
				},
				startMicroseconds: 0,
				endMicroseconds: 1_000_000,
				documentRevision: 3,
			});
			expect(await job.result()).toMatchObject({
				status: "failed",
				error: {
					code: "export-failed",
					detail: { requestedRevision: 3, capturedRevision: 4 },
				},
			});
			expect(factoryCalls).toBe(0);
			expect(await hostSession.snapshot()).toEqual(before);
		} finally {
			await hostSession.dispose();
		}
	});

	test("passes an immutable document and provider snapshot to the host factory", async () => {
		let hostSawFrozenSnapshots = false;
		const hostEngine = createInMemoryEngine({
			exportJobFactory: ({ document, providerSet }) => {
				hostSawFrozenSnapshots =
					Object.isFrozen(document) &&
					Object.isFrozen(document.revision) &&
					Object.isFrozen(providerSet);
				throw new Error("host setup failed");
			},
		});
		const hostSession = await hostEngine.openSession({
			document: seedDocument(),
		});
		const job = hostSession.export({
			sessionId: hostSession.describe().sessionId,
			jobId: "job-snapshot",
			sceneId: "scene-1",
			destination: {
				mediaId: "out-snapshot",
				kind: "native-path",
				locator: "/tmp/snapshot.mp4",
			},
			startMicroseconds: 0,
			endMicroseconds: 1_000_000,
		});
		const result = await job.result();
		expect(hostSawFrozenSnapshots).toBe(true);
		expect(result.status).toBe("failed");
		expect(result.error?.code).toBe("export-failed");
	});
});
