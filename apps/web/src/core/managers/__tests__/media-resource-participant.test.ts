import { expect, test } from "bun:test";
import type {
	ProjectDocument,
	ProjectTransactionOutcome,
} from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import {
	executeProjectTransactionJson,
	reapplyProjectDocumentDeltaJson,
} from "rimecut-wasm";
import { createHeadlessProjectAdapter } from "../headless-project-adapter";
const document: ProjectDocument = {
	projectId: "resource-participant",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "Resources",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "web", appVersion: "0.5.0" },
	},
	providers: {},
	media: [],
	scenes: [],
	timeline: {
		durationMicroseconds: 0,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48000,
		channels: 2,
	},
};
const media = {
	mediaId: "image",
	descriptorVersion: 1,
	metadata: { kind: "image" },
};
async function fixture() {
	const session = await createInMemoryEngine({
		projectTransactionExecutor: async (d, p) =>
			JSON.parse(
				executeProjectTransactionJson(JSON.stringify(d), JSON.stringify(p)),
			) as ProjectTransactionOutcome,
		projectTransactionHistoryExecutor: async (d, delta, direction) =>
			JSON.parse(
				reapplyProjectDocumentDeltaJson(
					JSON.stringify(d),
					JSON.stringify(delta),
					direction,
				),
			) as ProjectTransactionOutcome,
	}).openSession({ document });
	return { session, adapter: createHeadlessProjectAdapter(session) };
}

test("media lifecycle prepare precedes canonical membership and failed native transaction reverses only resource preparation", async () => {
	const { session, adapter } = await fixture();
	const open = new Set<string>();
	const visible: string[][] = [];
	let rollback = 0;
	const unregister = adapter.registerMediaResources?.({
		prepare: async (plan) => {
			expect((await session.snapshot()).media).toEqual([]);
			for (const id of plan.addedIds) open.add(id);
			return {
				commit: (target) => visible.push(target.map((media) => media.mediaId)),
				rollback: async () => {
					rollback++;
					for (const id of plan.addedIds) open.delete(id);
				},
			};
		},
	});
	try {
		const before = await session.snapshot();
		const result = await adapter.executeProjectTransaction({
			payloadVersion: 2,
			history: "record",
			operations: [
				{ op: "media.import", media },
				{ op: "media.remove", mediaIds: ["missing"] },
			],
		});
		expect(result.status).toBe("failed");
		expect(await session.snapshot()).toEqual(before);
		expect([...open]).toEqual([]);
		expect(visible).toEqual([]);
		expect(rollback).toBe(1);
		const applied = await adapter.executeProjectTransaction({
			payloadVersion: 2,
			history: "record",
			operations: [{ op: "media.import", media }],
		});
		expect(applied.status).toBe("applied");
		expect([...open]).toEqual(["image"]);
		expect(visible).toEqual([["image"]]);
		expect(adapter.getHistoryState()).toMatchObject({
			undoDepth: 1,
			redoDepth: 0,
		});
	} finally {
		unregister?.();
		await session.dispose();
	}
});

test("failed resource restoration keeps media undo retryable and actual redo reopens sources before membership", async () => {
	const { session, adapter } = await fixture();
	const open = new Set<string>();
	const visible: string[][] = [];
	let rejectOpen = false;
	const unregister = adapter.registerMediaResources?.({
		prepare: async (plan) => {
			if (rejectOpen && plan.addedIds.length)
				throw new Error("source unavailable");
			const old = new Set(open);
			for (const id of plan.addedIds) open.add(id);
			for (const id of plan.removedIds) open.delete(id);
			return {
				commit: (target) => visible.push(target.map((ref) => ref.mediaId)),
				rollback: async () => {
					open.clear();
					for (const id of old) open.add(id);
				},
			};
		},
	});
	try {
		expect(
			(
				await adapter.executeProjectTransaction({
					payloadVersion: 2,
					history: "record",
					operations: [{ op: "media.import", media }],
				})
			).status,
		).toBe("applied");
		expect(
			(
				await adapter.executeProjectTransaction({
					payloadVersion: 2,
					history: "record",
					operations: [{ op: "media.remove", mediaIds: ["image"] }],
				})
			).status,
		).toBe("applied");
		const before = await session.snapshot();
		const history = adapter.getHistoryState();
		rejectOpen = true;
		await expect(adapter.undoTimelineEdit()).rejects.toThrow(
			"source unavailable",
		);
		expect(await session.snapshot()).toEqual(before);
		expect(adapter.getHistoryState()).toEqual(history);
		expect([...open]).toEqual([]);
		rejectOpen = false;
		expect((await adapter.undoTimelineEdit()).status).toBe("applied");
		expect([...open]).toEqual(["image"]);
		expect((await session.snapshot()).media).toEqual([media]);
		expect((await adapter.undoTimelineEdit()).status).toBe("applied");
		expect([...open]).toEqual([]);
		expect((await session.snapshot()).media).toEqual([]);
		expect((await adapter.redoTimelineEdit()).status).toBe("applied");
		expect([...open]).toEqual(["image"]);
		expect((await session.snapshot()).media).toEqual([media]);
		expect(visible.at(-1)).toEqual(["image"]);
	} finally {
		unregister?.();
		await session.dispose();
	}
});
test("throwing media publication keeps canonical apply and undo redo resource lifecycle", async () => {
	const { session, adapter } = await fixture();
	const open = new Set<string>();
	const sourceBytes = new Set<string>();
	const unregister = adapter.registerMediaResources?.({
		prepare: async (plan) => {
			for (const id of plan.addedIds) {
				open.add(id);
				sourceBytes.add(id);
			}
			for (const id of plan.removedIds) open.delete(id);
			return {
				commit: () => {
					throw new Error("publication subscriber failed");
				},
				rollback: async () => undefined,
			};
		},
	});
	try {
		const imported = await adapter.executeProjectTransaction({
			payloadVersion: 2,
			history: "record",
			operations: [{ op: "media.import", media }],
		});
		expect(imported.status).toBe("applied");
		expect(sourceBytes.has(media.mediaId)).toBe(true);
		expect([...open]).toEqual([media.mediaId]);
		const removed = await adapter.executeProjectTransaction({
			payloadVersion: 2,
			history: "record",
			operations: [{ op: "media.remove", mediaIds: [media.mediaId] }],
		});
		expect(removed.status).toBe("applied");
		expect((await adapter.undoTimelineEdit()).status).toBe("applied");
		expect([...open]).toEqual([media.mediaId]);
		expect(sourceBytes.has(media.mediaId)).toBe(true);
		expect((await adapter.redoTimelineEdit()).status).toBe("applied");
		expect([...open]).toEqual([]);
		expect(sourceBytes.has(media.mediaId)).toBe(true);
	} finally {
		unregister?.();
		await session.dispose();
	}
});
test("composite media IDs do not collide with multiple IDs in undo redo lifecycle", async () => {
	const { session, adapter } = await fixture();
	const open = new Set<string>();
	const unregister = adapter.registerMediaResources?.({
		prepare: async (plan) => {
			for (const id of plan.addedIds) open.add(id);
			for (const id of plan.removedIds) open.delete(id);
			return {
				commit: () => undefined,
				rollback: async () => undefined,
			};
		},
	});
	const first = { ...media, mediaId: "a" };
	const second = { ...media, mediaId: "b" };
	const composite = { ...media, mediaId: "a\u0000b" };
	try {
		expect(
			(
				await adapter.executeProjectTransaction({
					payloadVersion: 2,
					history: "record",
					operations: [
						{ op: "media.import", media: first },
						{ op: "media.import", media: second },
					],
				})
			).status,
		).toBe("applied");
		expect([...open]).toEqual(["a", "b"]);
		expect(
			(
				await adapter.executeProjectTransaction({
					payloadVersion: 2,
					history: "record",
					operations: [
						{ op: "media.remove", mediaIds: ["a", "b"] },
						{ op: "media.import", media: composite },
					],
				})
			).status,
		).toBe("applied");
		expect([...open]).toEqual(["a\u0000b"]);
		expect((await adapter.undoTimelineEdit()).status).toBe("applied");
		expect([...open]).toEqual(["a", "b"]);
		expect((await adapter.redoTimelineEdit()).status).toBe("applied");
		expect([...open]).toEqual(["a\u0000b"]);
	} finally {
		unregister?.();
		await session.dispose();
	}
});
