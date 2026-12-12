import { expect, test } from "bun:test";
import {
	createInMemoryEngine,
	trimScenePayload,
} from "@rimecut/api/headless/host";
import type {
	HeadlessSession,
	ProjectCommand,
	ProjectDocument,
	SessionOpenOptions,
	TimelineEditCommand,
} from "@rimecut/api/headless/host";
import { TauriHeadlessEngine } from "./tauri-engine";
import type { TauriInvoke } from "./tauri-engine";

const document: ProjectDocument = {
	projectId: "replay-project",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "Replay",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "windows", appVersion: "0.5.0" },
	},
	providers: {},
	timeline: {
		durationMicroseconds: 1_000_000,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48_000,
		channels: 2,
	},
	scenes: [
		{
			sceneId: "scene",
			ownerFeatureId: "rimecut.timeline",
			payloadSchemaVersion: 1,
			payloadHash: "0".repeat(64),
			payload: {
				id: "scene",
				name: "Main",
				isMain: true,
				bookmarks: [],
				createdAt: "2026-10-13T00:00:00Z",
				updatedAt: "2026-10-13T00:00:00Z",
				tracks: {
					main: {
						id: "main",
						type: "video",
						name: "Main",
						elements: [
							{
								id: "clip",
								type: "video",
								name: "Clip",
								mediaId: "media",
								startTime: 0,
								duration: 120_000,
								trimStart: 0,
								trimEnd: 0,
								sourceDuration: 120_000,
								params: {},
							},
						],
					},
					overlay: [],
					audio: [],
				},
			},
		},
	],
};

for (const route of ["timeline", "project"] as const) {
	test(`${route} replay cannot roll the Tauri descriptor back behind the live snapshot`, async () => {
		const backing = createInMemoryEngine({ editExecutor: trimScenePayload });
		let native: HeadlessSession | undefined;
		const requireNative = () => {
			if (!native) throw new Error("Session not opened");
			return native;
		};
		const invoke: TauriInvoke = async <T>(
			cmd: string,
			args?: Record<string, unknown>,
		): Promise<T> => {
			if (cmd === "headless_open_session") {
				native = await backing.openSession(args?.options as SessionOpenOptions);
				return native.describe() as T;
			}
			if (cmd === "headless_execute_edit")
				return (await requireNative().executeEdit(
					args?.command as TimelineEditCommand,
				)) as T;
			if (cmd === "headless_apply")
				return (await requireNative().apply(
					args?.command as ProjectCommand,
				)) as T;
			if (cmd === "headless_snapshot")
				return (await requireNative().snapshot()) as T;
			if (cmd === "headless_describe") return requireNative().describe() as T;
			if (cmd === "headless_dispose")
				return (await requireNative().dispose()) as T;
			throw new Error(`Unexpected command ${cmd}`);
		};
		const engine = new TauriHeadlessEngine({
			invoke,
			capabilities: [],
			listen: async () => () => {},
		});
		const session = await engine.openSession({
			document: structuredClone(document),
		});
		try {
			const edit: TimelineEditCommand = {
				kind: "timeline.trim",
				commandId: "first-edit",
				expectedRevision: 0,
				sceneId: "scene",
				payload: { payloadVersion: 1, elementId: "clip", duration: 60_000 },
			};
			const project: ProjectCommand = {
				kind: "project.update-metadata",
				commandId: "first-project",
				expectedRevision: 0,
				payload: { title: "First title" },
			};
			const first =
				route === "timeline"
					? await session.executeEdit(edit)
					: await session.apply(project);
			expect(first.status).toBe("applied");
			const next = await session.apply({
				kind: "project.set-provider",
				commandId: "next",
				expectedRevision: 1,
				payload: {
					capability: "runtime.media.codec/v1",
					providerId: "org.rimecut.web-codec",
					capabilityVersion: "v1",
				},
			});
			expect(next.status).toBe("applied");
			const before = await session.snapshot();
			const replay =
				route === "timeline"
					? await session.executeEdit(edit)
					: await session.apply(project);
			expect(replay).toEqual(first);
			expect(await session.snapshot()).toEqual(before);
			expect(session.describe().revision).toEqual(before.revision);
			expect(session.describe().providers).toEqual(before.providers);
		} finally {
			await session.dispose();
		}
	});
}
