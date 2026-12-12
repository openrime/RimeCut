import { expect, test } from "bun:test";
import {
	createInMemoryEngine,
	parseProjectTransactionPayload,
	type ProjectDocument,
	type ProjectTransactionOutcome,
} from "../src/headless/host";
const seed: ProjectDocument = {
	projectId: "media-boundary",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "Media",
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
	mediaId: "new-media",
	descriptorVersion: 1,
	metadata: { kind: "image" },
	extra: { keep: null },
};
test("media v2 remains closed while original v1 operations retain their journal dialect", () => {
	expect(
		parseProjectTransactionPayload({
			payloadVersion: 1,
			history: "record",
			operations: [
				{ op: "project.update-metadata", updates: { title: "Old journal" } },
			],
		}),
	).not.toBeNull();
	const operation = { op: "media.import", media };
	expect(
		parseProjectTransactionPayload({
			payloadVersion: 1,
			history: "record",
			operations: [operation],
		}),
	).toBeNull();
	expect(
		parseProjectTransactionPayload({
			payloadVersion: 2,
			history: "record",
			operations: [operation],
		}),
	).not.toBeNull();
	for (const op of [
		{
			op: "scene.edit-timeline",
			sceneId: "s",
			operations: [
				{
					kind: "timeline.delete",
					commandId: "inner",
					payload: { payloadVersion: 1, elementIds: ["x"] },
				},
			],
		},
		{
			op: "scene.edit-timeline",
			sceneId: "s",
			operations: [
				{
					kind: "timeline.delete",
					unexpected: true,
					payload: { payloadVersion: 1, elementIds: ["x"] },
				},
			],
		},
		{ op: "media.remove", mediaIds: ["x", "x"] },
	])
		expect(
			parseProjectTransactionPayload({
				payloadVersion: 2,
				history: "record",
				operations: [op],
			}),
		).toBeNull();
});
for (const version of [1, 2])
	test(`metadata-only v${version} executor cannot smuggle media ownership into its delta`, async () => {
		const session = await createInMemoryEngine({
			projectTransactionExecutor: async (
				document,
			): Promise<ProjectTransactionOutcome> => ({
				status: "changed",
				document: { ...document, media: [media] },
				delta: {
					changes: [
						{
							path: "/media",
							before: { present: true, value: [] },
							after: { present: true, value: [media] },
						},
					],
				},
			}),
		}).openSession({ document: seed });
		try {
			const before = await session.snapshot();
			expect(
				(
					await session.apply({
						kind: "project.transaction",
						commandId: "smuggled",
						expectedRevision: 0,
						payload: {
							payloadVersion: version,
							history: "record",
							operations: [
								{
									op: "project.update-metadata",
									updates: { title: "Changed" },
								},
							],
						},
					})
				).status,
			).toBe("failed");
			expect(await session.snapshot()).toEqual(before);
			expect((await session.undoEdit()).status).toBe("failed");
		} finally {
			await session.dispose();
		}
	});
test("a v2 media operation may change only its owned media delta and cannot mutate providers", async () => {
	let providers = false;
	const session = await createInMemoryEngine({
		projectTransactionExecutor: async (
			document,
		): Promise<ProjectTransactionOutcome> => ({
			status: "changed",
			document: {
				...document,
				media: [media],
				...(providers
					? {
							providers: {
								unexpected: {
									providerId: "org.test.invalid",
									capabilityVersion: "v1",
								},
							},
						}
					: {}),
			},
			delta: {
				changes: [
					{
						path: "/media",
						before: { present: true, value: [] },
						after: { present: true, value: [media] },
					},
				],
			},
		}),
	}).openSession({ document: seed });
	try {
		const command = {
			kind: "project.transaction" as const,
			commandId: "retry",
			expectedRevision: 0,
			payload: {
				payloadVersion: 2,
				history: "record",
				operations: [{ op: "media.import", media }],
			},
		};
		providers = true;
		expect((await session.apply(command)).status).toBe("failed");
		expect(await session.snapshot()).toEqual(seed);
		providers = false;
		expect(await session.apply(command)).toMatchObject({
			status: "applied",
			history: { undoDepth: 1, redoDepth: 0 },
		});
		expect((await session.snapshot()).media).toEqual([media]);
	} finally {
		await session.dispose();
	}
});
