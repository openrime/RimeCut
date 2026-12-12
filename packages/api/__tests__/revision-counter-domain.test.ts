import { describe, expect, test } from "bun:test";
import {
	createInMemoryEngine,
	type ProjectDocument,
} from "../src/headless/host";
import { trimScenePayload } from "../src/headless/edit-executors";

const MAX = Number.MAX_SAFE_INTEGER;
const HASH = "0".repeat(64);

function document(counter: number): ProjectDocument {
	return {
		projectId: "revision-domain",
		schemaVersion: 2,
		revision: { counter, hash: HASH },
		metadata: {
			title: "Test",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "0.5.0" },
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
				payloadHash: HASH,
				payload: {
					id: "scene",
					name: "main",
					isMain: true,
					order: 0,
					tracks: {
						overlay: [],
						audio: [],
						main: {
							id: "main",
							name: "Main",
							type: "video",
							hidden: false,
							elements: [
								{
									id: "clip",
									name: "clip",
									type: "video",
									startTime: 0,
									duration: 240_000,
									trimStart: 0,
									trimEnd: 0,
									params: {},
									mediaId: "media",
									sourceDuration: 240_000,
								},
							],
						},
					},
					bookmarks: [],
					createdAt: "2026-10-13T00:00:00Z",
					updatedAt: "2026-10-13T00:00:00Z",
				},
			},
		],
	};
}

const metadata = (
	commandId: string,
	expectedRevision: number,
	title: string,
) => ({
	kind: "project.update-metadata" as const,
	commandId,
	expectedRevision,
	payload: { title },
});
const trim = (
	commandId: string,
	expectedRevision: number,
	duration: number,
) => ({
	kind: "timeline.trim" as const,
	commandId,
	expectedRevision,
	sceneId: "scene",
	payload: { payloadVersion: 1 as const, elementId: "clip", duration },
});

describe("portable revision counter domain", () => {
	test("rejects unsafe native-style SDK document counters at ingress", async () => {
		await expect(
			createInMemoryEngine().openSession({ document: document(MAX + 1) }),
		).rejects.toMatchObject({ code: "session-invalid" });
	});

	test("opens the maximum and rejects changes without events", async () => {
		const engine = createInMemoryEngine({
			editExecutor: (draft, command) =>
				Promise.resolve(trimScenePayload(draft, command)),
		});
		const session = await engine.openSession({ document: document(MAX) });
		const before = await session.snapshot();
		const events: unknown[] = [];
		session.subscribe((event) => events.push(event));
		const applied = await session.apply(metadata("cached", MAX, "changed"));
		expect(applied.status).toBe("failed");
		expect((await session.snapshot()).revision).toEqual(before.revision);
		expect(events).toEqual([]);
	});

	test("allows the last safe increment then rejects changed commits atomically", async () => {
		const engine = createInMemoryEngine({
			editExecutor: (draft, command) =>
				Promise.resolve(trimScenePayload(draft, command)),
		});
		const session = await engine.openSession({ document: document(MAX - 1) });
		const events: unknown[] = [];
		session.subscribe((event) => events.push(event));
		const accepted = await session.apply(metadata("last", MAX - 1, "last"));
		expect(accepted.status).toBe("applied");
		const before = await session.snapshot();
		expect(await session.apply(metadata("last", MAX - 1, "last"))).toEqual(
			accepted,
		);
		const failed = await session.apply(metadata("overflow", MAX, "overflow"));
		expect(failed).toMatchObject({
			status: "failed",
			error: {
				code: "project-command-rejected",
				detail: { reason: "revision-exhausted" },
			},
		});
		expect(await session.snapshot()).toEqual(before);
		const editFailed = await session.executeEdit(
			trim("edit-overflow", MAX, 120_000),
		);
		expect(editFailed).toMatchObject({
			status: "failed",
			error: {
				code: "project-command-rejected",
				detail: { reason: "revision-exhausted" },
			},
		});
		expect(await session.snapshot()).toEqual(before);
		expect(events).toHaveLength(1);
	});

	test("the last edit commit preserves retryable history and replay", async () => {
		const engine = createInMemoryEngine({
			editExecutor: (draft, command) =>
				Promise.resolve(trimScenePayload(draft, command)),
		});
		const session = await engine.openSession({ document: document(MAX - 1) });
		const command = trim("last-edit", MAX - 1, 120_000);
		const accepted = await session.executeEdit(command);
		expect(accepted.status).toBe("applied");
		const before = await session.snapshot();
		expect(before.revision.counter).toBe(MAX);
		expect(await session.executeEdit(command)).toEqual(accepted);
		for (let retry = 0; retry < 2; retry++) {
			expect(await session.undoEdit()).toMatchObject({
				status: "failed",
				error: {
					code: "project-command-rejected",
					detail: { reason: "revision-exhausted" },
				},
			});
		}
		expect(await session.snapshot()).toEqual(before);
	});
});
