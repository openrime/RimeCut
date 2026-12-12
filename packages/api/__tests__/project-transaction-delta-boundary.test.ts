import { expect, test } from "bun:test";
import {
	createInMemoryEngine,
	type DocumentDelta,
	type ProjectDocument,
	type ProjectTransactionOutcome,
} from "../src/headless/host";

const payload = {
	payloadVersion: 1,
	history: "record",
	operations: [{ op: "project.update-metadata", updates: { title: "After" } }],
} as const;
const seed: ProjectDocument = {
	projectId: "delta-boundary",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "Before",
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
	renderSettings: {
		width: 1920,
		height: 1080,
		background: { type: "color", color: "#000000" },
	},
};

test("an overlapping executor delta is rejected before mutation or caching, and the same command ID remains retryable", async () => {
	let valid = false;
	const session = await createInMemoryEngine({
		projectTransactionExecutor: async (document) => {
			if (valid)
				return {
					status: "changed",
					document: {
						...document,
						metadata: { ...document.metadata, title: "After" },
					},
					delta: {
						changes: [
							{
								path: "/metadata/title",
								before: { present: true, value: "Before" },
								after: { present: true, value: "After" },
							},
						],
					},
				};
			return {
				status: "changed",
				document: {
					...document,
					renderSettings: { ...document.renderSettings!, width: 2000 },
				},
				delta: {
					changes: [
						{
							path: "/renderSettings",
							before: { present: true, value: document.renderSettings },
							after: {
								present: true,
								value: { ...document.renderSettings, width: 1000 },
							},
						},
						{
							path: "/renderSettings/width",
							before: { present: true, value: 1000 },
							after: { present: true, value: 2000 },
						},
					],
				},
			};
		},
	}).openSession({ document: structuredClone(seed) });
	try {
		const events: unknown[] = [];
		const subscription = session.subscribe((event) => events.push(event));
		try {
			const before = await session.snapshot();
			const command = {
				kind: "project.transaction",
				commandId: "retryable-delta",
				expectedRevision: 0,
				payload,
			} as const;
			expect(await session.apply(command)).toMatchObject({ status: "failed" });
			expect(await session.snapshot()).toEqual(before);
			expect(events).toEqual([]);
			valid = true;
			const accepted = await session.apply(command);
			expect(accepted).toMatchObject({
				status: "applied",
				nextRevision: { counter: 1 },
				history: { undoDepth: 1, redoDepth: 0 },
			});
			expect(events).toHaveLength(1);
		} finally {
			subscription.unsubscribe();
		}
	} finally {
		await session.dispose();
	}
});

for (const malformed of [
	{
		changes: [
			{
				path: "/metadata/title",
				before: { present: true, value: "Before" },
				after: { present: true, value: "After", unexpected: true },
			},
		],
	},
	{
		changes: [
			{
				path: "/metadata/title",
				before: { present: true, value: "Before" },
				after: { present: true },
			},
		],
	},
	{
		changes: [
			{
				path: "/metadata/title",
				before: { present: false, value: null },
				after: { present: true, value: "After" },
			},
		],
	},
]) {
	test(`malformed generated presence is rejected atomically: ${JSON.stringify(malformed)}`, async () => {
		// This intentionally malformed injected outcome verifies the Session's
		// untrusted executor seam; it does not stand in for native policy evidence.
		const session = await createInMemoryEngine({
			projectTransactionExecutor: async (document) => ({
				status: "changed",
				document: {
					...document,
					metadata: { ...document.metadata, title: "After" },
				},
				delta: malformed as unknown as DocumentDelta,
			}),
		}).openSession({ document: structuredClone(seed) });
		try {
			const before = await session.snapshot();
			expect(
				await session.apply({
					kind: "project.transaction",
					commandId: "bad-presence",
					expectedRevision: 0,
					payload,
				}),
			).toMatchObject({ status: "failed" });
			expect(await session.snapshot()).toEqual(before);
		} finally {
			await session.dispose();
		}
	});
}

for (const annotation of [false, true]) {
	test(`an open scene group ${annotation ? "allows annotation-only" : "rejects unrecorded business"} transactions`, async () => {
		const session = await createInMemoryEngine({
			projectTransactionExecutor: async (
				document,
			): Promise<ProjectTransactionOutcome> =>
				annotation
					? {
							status: "changed",
							document: {
								...document,
								metadata: { ...document.metadata, updatedAtMs: 1 },
							},
							delta: {
								changes: [
									{
										path: "/metadata/updatedAtMs",
										before: { present: true, value: 0 },
										after: { present: true, value: 1 },
									},
								],
							},
						}
					: {
							status: "changed",
							document: {
								...document,
								metadata: { ...document.metadata, title: "After" },
							},
							delta: {
								changes: [
									{
										path: "/metadata/title",
										before: { present: true, value: "Before" },
										after: { present: true, value: "After" },
									},
								],
							},
						},
		}).openSession({ document: structuredClone(seed) });
		try {
			await session.beginEditGroup("open");
			const before = await session.snapshot();
			const result = await session.apply({
				kind: "project.transaction",
				commandId: "group-none",
				expectedRevision: 0,
				payload: {
					payloadVersion: 1,
					history: "none",
					operations: [
						{
							op: "project.update-metadata",
							updates: annotation ? { updatedAtMs: 1 } : { title: "After" },
						},
					],
				},
			});
			if (annotation) {
				expect(result).toMatchObject({
					status: "applied",
					history: { undoDepth: 0, redoDepth: 0 },
				});
				expect((await session.snapshot()).metadata.updatedAtMs).toBe(1);
			} else {
				expect(result).toMatchObject({
					status: "failed",
					error: {
						message:
							"document transactions cannot execute inside a scene edit group",
					},
				});
				expect(await session.snapshot()).toEqual(before);
			}
			await session.endEditGroup();
		} finally {
			await session.dispose();
		}
	});
}
