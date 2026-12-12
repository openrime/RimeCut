import { expect, test } from "bun:test";
import {
	DEFAULT_PUBLIC_PROVIDER_SET,
	DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
} from "@rimecut/api";
import type {
	ProjectDocument,
	TimelineEditCommand,
} from "@rimecut/api/headless";
import { createWorkerHostEngine } from "./worker-host-engine";

const document: ProjectDocument = {
	projectId: "worker-public-providers",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "Worker public providers",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "web", appVersion: "0.4.0" },
	},
	providers: Object.fromEntries(
		Object.entries(DEFAULT_PUBLIC_PROVIDER_SELECTIONS).map(
			([capability, providerId]) => [
				capability,
				{
					providerId,
					capabilityVersion: capability.slice(capability.lastIndexOf("/") + 1),
				},
			],
		),
	),
	timeline: {
		durationMicroseconds: 1,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48_000,
		channels: 2,
	},
	media: [{ mediaId: "media-a", descriptorVersion: 1, metadata: {} }],
	scenes: [],
};

test("YOLO provider catalog creates fresh mutable implementations for leases", async () => {
	const { getYoloCapabilityProviders } = await import(
		"@rimecut/provider-tracking-yolov8n"
	);
	const first = getYoloCapabilityProviders().find(
		({ capability }) => capability === "compute.tracking.detect/v1",
	)?.implementation;
	const second = getYoloCapabilityProviders().find(
		({ capability }) => capability === "compute.tracking.detect/v1",
	)?.implementation;
	expect(first).toBeDefined();
	expect(second).toBeDefined();
	expect(first).not.toBe(second);
});

test("Worker YOLO provider leases own independent implementations per session", async () => {
	const engine = await createWorkerHostEngine();
	const selection = {
		providerId: "org.rimecut.tracking-yolov8n",
		capabilityVersion: "v1",
	};
	const open = (projectId: string) =>
		engine.openSession({
			document: {
				...document,
				projectId,
				providers: {
					"compute.tracking.detect/v1": selection,
					"compute.tracking.track/v1": selection,
				},
			},
		});
	const first = await open("yolo-session-first");
	const second = await open("yolo-session-second");
	try {
		const providerOne = first.describe().providers;
		const providerTwo = second.describe().providers;
		expect(providerOne).toEqual({
			"compute.tracking.detect/v1": selection,
			"compute.tracking.track/v1": selection,
		});
		expect(providerTwo).toEqual(providerOne);

		// Disposing one session must not dispose another session's provider
		// implementations, which have independent mutable frame/session state.
		await first.dispose();
		expect(second.describe().providers).toEqual(providerTwo);
	} finally {
		await Promise.allSettled([first.dispose(), second.dispose()]);
	}
});

test("Worker acquires every locked default public provider", async () => {
	const engine = await createWorkerHostEngine();
	const session = await engine.openSession({ document });

	expect(session.describe().providers).toEqual(document.providers);
	const capabilities = engine.listCapabilities();
	// Every default public provider must be acquirable; additional
	// registered providers (e.g. the YOLO tracker for tracking.track/v1)
	// extend the lists rather than replacing them.
	for (const { capability, providerId } of DEFAULT_PUBLIC_PROVIDER_SET) {
		expect(capabilities).toContainEqual({
			capability,
			providers: expect.arrayContaining([providerId]),
		});
	}

	await session.dispose();
});

test("Worker session splits trimmed speed curves at the canonical source position", async () => {
	const engine = await createWorkerHostEngine();
	const session = await engine.openSession({
		document: {
			...document,
			providers: {},
			scenes: [
				{
					sceneId: "curve-scene",
					ownerFeatureId: "rimecut.timeline",
					payloadSchemaVersion: 1,
					payloadHash: "0".repeat(64),
					payload: {
						id: "curve-scene",
						tracks: {
							overlay: [],
							audio: [],
							main: {
								id: "main",
								type: "video",
								elements: [
									{
										id: "curve",
										type: "video",
										mediaId: "media",
										startTime: 0,
										duration: 240000,
										trimStart: 240000,
										trimEnd: 0,
										retime: {
											mode: "curve",
											points: [
												{
													id: "a",
													sourceTime: 0,
													rate: 1,
													segmentToNext: "step",
													tangentMode: "flat",
												},
												{
													id: "b",
													sourceTime: 360000,
													rate: 2,
													segmentToNext: "step",
													tangentMode: "flat",
												},
											],
										},
									},
								],
							},
						},
					},
				},
			],
		},
	});
	try {
		const result = await session.executeEdit({
			kind: "timeline.split",
			commandId: "split-curve",
			expectedRevision: 0,
			sceneId: "curve-scene",
			payload: { payloadVersion: 1, elementId: "curve", splitAtTime: 180000 },
		});
		expect(result.status).toBe("applied");
		const snapshot = await session.snapshot();
		const payload = snapshot.scenes[0].payload as {
			tracks: { main: { elements: { trimStart: number; trimEnd: number }[] } };
		};
		expect(payload.tracks.main.elements[0].trimEnd).toBe(120000);
		expect(payload.tracks.main.elements[1].trimStart).toBe(480000);
	} finally {
		await session.dispose();
	}
});

function routeScene() {
	return {
		id: "route-scene",
		name: "Route scene",
		sceneOpaque: { retained: [null, { future: true }] },
		tracks: {
			main: {
				id: "main",
				name: "Main Track",
				type: "video",
				trackOpaque: { retained: true },
				elements: [
					{ id: "c", startTime: 240000 },
					{ id: "a", startTime: 0 },
					{ id: "b", startTime: 120000 },
				].map((clip) => ({
					...clip,
					name: `Clip ${clip.id}`,
					type: "video",
					duration: 120000,
					trimStart: 0,
					trimEnd: 0,
					mediaId: `media-${clip.id}`,
					params: { opacity: 0.6, nested: [null, true] },
					effects: [
						{
							id: "fx",
							type: "effect-brightness",
							enabled: false,
							params: { bright: 0.2 },
							effectOpaque: true,
						},
					],
					animations: {
						opacity: { keys: [{ id: "key", time: 0, value: 0.6 }] },
					},
					elementOpaque: { retained: clip.id },
					masks: [
						{
							id: "mask",
							type: "freeform",
							maskOpaque: { retained: [1, null] },
							params: {
								centerX: 0,
								centerY: 0,
								rotation: 90,
								scale: 2,
								closed: false,
								feather: 10,
								inverted: false,
								paramOpaque: { retained: true },
								path: [] as {
									id: string;
									x: number;
									y: number;
									inX: number;
									inY: number;
									outX: number;
									outY: number;
								}[],
							},
						},
					],
				})),
				transitions: [] as Record<string, unknown>[],
			},
			overlay: [],
			audio: [],
			containerOpaque: { retained: ["tracks", true] },
		},
	};
}

test("Worker factory routes timeline.duplicate to the native WASM executor", async () => {
	const original = routeScene();
	const engine = await createWorkerHostEngine();
	const session = await engine.openSession({
		document: {
			...document,
			providers: {},
			scenes: [
				{
					sceneId: "route-scene",
					ownerFeatureId: "rimecut.timeline",
					payloadSchemaVersion: 1,
					payloadHash: "0".repeat(64),
					payload: original,
				},
			],
		},
	});
	try {
		const result = await session.executeEdit({
			kind: "timeline.duplicate",
			commandId: "duplicate-via-wasm",
			expectedRevision: 0,
			sceneId: "route-scene",
			payload: {
				payloadVersion: 1,
				tracks: [
					{
						sourceTrackId: "main",
						newTrackId: "duplicate-track",
						elements: [{ elementId: "a", newElementId: "duplicate-a" }],
					},
				],
			},
		});
		expect(result.status, JSON.stringify(result)).toBe("applied");
		const payload = (await session.snapshot()).scenes[0]?.payload as {
			tracks: {
				main: { elements: Array<{ id: string }> };
				overlay: Array<{
					id: string;
					elements: Array<{ id: string; elementOpaque?: unknown }>;
				}>;
			};
		};
		expect(payload.tracks.main.elements.map((element) => element.id)).toEqual([
			"c",
			"a",
			"b",
		]);
		expect(payload.tracks.overlay[0]).toMatchObject({
			id: "duplicate-track",
			elements: [{ id: "duplicate-a", elementOpaque: { retained: "a" } }],
		});
	} finally {
		await session.dispose();
	}
});

test("Worker factory routes timeline.paste to the native WASM executor", async () => {
	const original = routeScene();
	const engine = await createWorkerHostEngine();
	const session = await engine.openSession({
		document: {
			...document,
			providers: {},
			media: [
				{
					mediaId: "media-a",
					descriptorVersion: 1,
					metadata: { kind: "video" },
				},
			],
			scenes: [
				{
					sceneId: "route-scene",
					ownerFeatureId: "rimecut.timeline",
					payloadSchemaVersion: 1,
					payloadHash: "0".repeat(64),
					payload: original,
				},
			],
		},
	});
	try {
		const result = await session.executeEdit({
			kind: "timeline.paste",
			commandId: "paste-via-wasm",
			expectedRevision: 0,
			sceneId: "route-scene",
			payload: {
				payloadVersion: 1,
				time: 480000,
				tracks: [
					{
						sourceTrackId: "main",
						newTrackId: "paste-track",
						trackType: "video",
						elements: [
							{
								newElementId: "paste-a",
								elementData: {
									type: "video",
									name: "Copied clip",
									mediaId: "media-a",
									startTime: 0,
									duration: 120000,
									trimStart: 0,
									trimEnd: 0,
									params: { opacity: 0.5 },
								},
							},
						],
					},
				],
			},
		});
		expect(result.status, JSON.stringify(result)).toBe("applied");
		const snapshot = await session.snapshot();
		const payload = snapshot.scenes[0]?.payload;
		if (!payload || typeof payload !== "object" || !("tracks" in payload))
			throw new Error("missing route scene payload");
		expect(payload.tracks).toMatchObject({
			overlay: [],
			main: {
				id: "main",
				elements: [
					...original.tracks.main.elements,
					{
						id: "paste-a",
						type: "video",
						name: "Copied clip",
						startTime: 480000,
						duration: 120000,
						trimStart: 0,
						trimEnd: 0,
						params: { opacity: 0.5 },
						mediaId: "media-a",
					},
				],
			},
		});
	} finally {
		await session.dispose();
	}
});

async function expectFactoryRoute(
	kind:
		| "timeline.edit-transition"
		| "timeline.edit-mask"
		| "timeline.edit-animation"
		| "timeline.edit-retime"
		| "timeline.edit-movement",
	payload: Record<string, unknown>,
	batched: boolean,
	original: ReturnType<typeof routeScene>,
	expected: ReturnType<typeof routeScene>,
) {
	const engine = await createWorkerHostEngine();
	const originalScenes = [
		{
			sceneId: "route-scene",
			ownerFeatureId: "rimecut.timeline",
			payloadSchemaVersion: 1,
			payloadHash: "0".repeat(64),
			payload: original,
		},
	];
	const expectedScenes = [{ ...originalScenes[0], payload: expected }];
	const session = await engine.openSession({
		document: { ...document, providers: {}, scenes: originalScenes },
	});
	try {
		const operation = { kind, payload: { payloadVersion: 1, ...payload } };
		const result = await session.executeEdit({
			kind: batched ? "timeline.batch" : kind,
			commandId: `route-${payload.action}-${batched}`,
			expectedRevision: 0,
			sceneId: "route-scene",
			payload: batched
				? { payloadVersion: 1, operations: [operation] }
				: operation.payload,
		} as TimelineEditCommand);
		expect(result.status).toBe("applied");
		expect(session.describe().revision.counter).toBe(1);
		expect((await session.snapshot()).scenes).toEqual(expectedScenes);
		await session.undoEdit();
		expect((await session.snapshot()).scenes).toEqual(originalScenes);
		await session.redoEdit();
		expect((await session.snapshot()).scenes).toEqual(expectedScenes);
	} finally {
		await session.dispose();
	}
}

for (const batched of [false, true]) {
	const route = batched ? "isolated single-operation batch" : "standalone";
	test(`Worker factory applies transitions using chronological neighbors and first selection (${route})`, async () => {
		const original = routeScene();
		const expected = structuredClone(original);
		expected.tracks.main.transitions.push({
			id: "inserted",
			type: "transition-burn",
			duration: 72000,
			params: { colorX: 3, colorY: 0.9, colorZ: 0.4 },
			enabled: true,
			elementAId: "b",
			elementBId: "c",
		});
		await expectFactoryRoute(
			"timeline.edit-transition",
			{
				action: "apply",
				transitionId: "inserted",
				type: "transition-burn",
				duration: 72000,
				params: { colorX: 3, colorY: 0.9, colorZ: 0.4 },
				selection: [
					{ trackId: "main", elementId: "b" },
					{ trackId: "main", elementId: "a" },
				],
				playheadTime: 120000,
				existingPolicy: "change-type",
			},
			batched,
			original,
			expected,
		);
	});
	test(`Worker factory changes the first prefix match with properties rounding (${route})`, async () => {
		const original = routeScene();
		original.tracks.main.transitions = [
			{
				id: "needle-prefix",
				type: "transition-fade",
				duration: 48000,
				enabled: false,
				params: { old: 1 },
				elementAId: "a",
				elementBId: "b",
				transitionOpaque: { retained: true },
			},
			{
				id: "needle",
				type: "transition-fade",
				duration: 60000,
				enabled: true,
				params: { old: 2 },
				elementAId: "b",
				elementBId: "c",
				transitionOpaque: { retained: false },
			},
		];
		const expected = structuredClone(original);
		expected.tracks.main.transitions[0].duration = 12001;
		await expectFactoryRoute(
			"timeline.edit-transition",
			{
				action: "set-duration",
				target: { mode: "first-match", query: "needle" },
				duration: 12000.6,
				policy: "properties",
			},
			batched,
			original,
			expected,
		);
	});
	test(`Worker factory recenters the first mask point and resets static transforms (${route})`, async () => {
		const original = routeScene();
		const expected = structuredClone(original);
		Object.assign(expected.tracks.main.elements[1].masks[0].params, {
			centerX: 0.2,
			centerY: -0.3,
			rotation: 0,
			scale: 1,
			path: [{ id: "appended", x: 0, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 }],
		});
		await expectFactoryRoute(
			"timeline.edit-mask",
			{
				action: "append-point",
				sourceTrackId: "main",
				elementId: "a",
				maskId: "mask",
				pointId: "appended",
				canvasPoint: { x: 140, y: 70 },
				bounds: { cx: 100, cy: 100, width: 200, height: 100, rotation: 37 },
				localTime: 50,
			},
			batched,
			original,
			expected,
		);
	});
	test(`Worker factory settles captured animation values without baking static bases (${route})`, async () => {
		const original = routeScene();
		Object.assign(original.tracks.main.elements[1].animations.opacity.keys[0], {
			segmentToNext: "linear",
			tangentMode: "flat",
		});
		const expected = structuredClone(original);
		expected.tracks.main.elements[1].animations.opacity = {
			keys: [
				{ id: "key", time: 0, value: 0.6 },
				{ id: "captured", time: 60000, value: 0.35 },
			],
		};
		Object.assign(expected.tracks.main.elements[1].animations.opacity.keys[0], {
			segmentToNext: "linear",
			tangentMode: "flat",
		});
		Object.assign(expected.tracks.main.elements[1].animations.opacity.keys[1], {
			segmentToNext: "linear",
			tangentMode: "flat",
		});
		await expectFactoryRoute(
			"timeline.edit-animation",
			{
				action: "property-value",
				sourceTrackId: "main",
				elementId: "a",
				propertyPath: "opacity",
				capturedTime: 60000,
				value: 0.35,
				keyframeId: "captured",
				descriptor: {
					version: 1,
					target: {
						kind: "element-param",
						elementType: "video",
						paramKey: "opacity",
					},
					codec: "scalar-number-v1",
					value: {
						type: "number",
						defaultValue: 1,
						min: 0,
						max: 1,
						step: 0.01,
					},
				},
			},
			batched,
			original,
			expected,
		);
	});
	test(`Worker factory derives native speed duration and persists pitch (${route})`, async () => {
		const original = routeScene();
		Object.assign(original.tracks.main.elements[1].animations.opacity.keys[0], {
			segmentToNext: "linear",
			tangentMode: "flat",
		});
		const expected = structuredClone(original);
		expected.tracks.main.elements[1].duration = 60000;
		Object.assign(expected.tracks.main.elements[1], {
			retime: { rate: 2, maintainPitch: false },
		});
		await expectFactoryRoute(
			"timeline.edit-retime",
			{
				action: "set-constant",
				sourceTrackId: "main",
				elementId: "a",
				rate: 2,
				maintainPitch: false,
			},
			batched,
			original,
			expected,
		);
	});
	test(`Worker factory applies native movement presets and inherits the camera pose (${route})`, async () => {
		const original = routeScene();
		Object.assign(original.tracks.main.elements[1].params, {
			"panorama.mode": "little-planet",
			"panorama.pan": 720,
		});
		const expected = structuredClone(original);
		Object.assign(expected.tracks.main.elements[1], {
			movements: [
				{
					id: "new-camera",
					presetId: "relative-pan",
					label: "Pan",
					startTime: 12000.25,
					duration: 24000.5,
					curveStart: 0,
					curveEnd: 1,
					transitionEasing: [0.42, 0, 0.58, 1],
					params: { "panorama.mode": "little-planet" },
					channels: {
						"panorama.pan": [
							{ time: 0, value: 720 },
							{ time: 1, value: 810 },
						],
						"panorama.fov": [
							{ time: 0, value: 142.39687295379153 },
							{ time: 1, value: 142.39687295379153 },
						],
						"panorama.distortion": [
							{ time: 0, value: 0.6 },
							{ time: 1, value: 0.6 },
						],
						"panorama.tilt": [
							{ time: 0, value: 0 },
							{ time: 1, value: 0 },
						],
						"panorama.roll": [
							{ time: 0, value: 0 },
							{ time: 1, value: 0 },
						],
					},
				},
			],
		});
		await expectFactoryRoute(
			"timeline.edit-movement",
			{
				action: "apply-preset",
				sourceTrackId: "main",
				elementId: "a",
				movementId: "new-camera",
				startTime: 12000.25,
				preset: {
					id: "relative-pan",
					label: "Pan",
					duration: 24000.5,
					channels: {
						"panorama.pan": [
							{ time: 0, value: 0 },
							{ time: 1, value: 90 },
						],
					},
					params: {},
					relativeChannels: ["panorama.pan"],
				},
			},
			batched,
			original,
			expected,
		);
	});
}

test("Worker factory routes document transactions atomically and reuses document history", async () => {
	const engine = await createWorkerHostEngine();
	const seed: ProjectDocument = {
		...document,
		providers: {},
		timeline: { ...document.timeline, durationMicroseconds: 3_000_000 },
		currentSceneId: "route-scene",
		scenes: [
			{
				sceneId: "route-scene",
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: "0".repeat(64),
				payload: { ...routeScene(), isMain: true, order: 0 },
			},
		],
	};
	const session = await engine.openSession({ document: seed });
	const opened = await session.snapshot();
	try {
		const applied = await session.apply({
			kind: "project.transaction",
			commandId: "worker-document-create",
			expectedRevision: 0,
			payload: {
				payloadVersion: 1,
				history: "record",
				operations: [
					{
						op: "project.update-settings",
						updates: { frameRateNumerator: 24 },
					},
					{
						op: "scene.create",
						sceneId: "created",
						mainTrackId: "created-main",
						name: "Created",
						isMain: false,
						createdAt: "2026-01-01T00:00:00.000Z",
						updatedAt: "2026-01-01T00:00:00.000Z",
					},
					{ op: "scene.set-current", sceneId: "created" },
				],
			},
		});
		expect(applied, JSON.stringify(applied)).toMatchObject({
			status: "applied",
		});
		const changed = await session.snapshot();
		expect(changed.revision.counter).toBe(1);
		expect(changed.currentSceneId).toBe("created");
		expect(changed.timeline).toEqual({
			...seed.timeline,
			frameRateNumerator: 24,
		});
		expect(changed.scenes[0]).toEqual(seed.scenes[0]);
		expect(changed.scenes[1].payload).toEqual({
			id: "created",
			name: "Created",
			isMain: false,
			order: 1,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			tracks: {
				main: {
					id: "created-main",
					name: "Main Track",
					type: "video",
					muted: false,
					hidden: false,
					elements: [],
				},
				overlay: [],
				audio: [],
			},
			bookmarks: [],
		});
		const rejected = await session.apply({
			kind: "project.transaction",
			commandId: "worker-document-reject",
			expectedRevision: 1,
			payload: {
				payloadVersion: 1,
				history: "record",
				operations: [
					{
						op: "project.update-settings",
						updates: { frameRateNumerator: 60 },
					},
					{ op: "scene.set-current", sceneId: "missing" },
				],
			},
		});
		expect(rejected.status).toBe("failed");
		expect(await session.snapshot()).toEqual(changed);
		await session.undoEdit();
		const { revision: undoRevision, ...undone } = await session.snapshot();
		const { revision: seedRevision, ...original } = opened;
		expect(undoRevision.counter).toBe(2);
		expect(seedRevision.counter).toBe(0);
		expect(undone).toEqual(original);
		await session.redoEdit();
		const { revision: redoRevision, ...redone } = await session.snapshot();
		const { revision: changedRevision, ...expected } = changed;
		expect(redoRevision.counter).toBe(3);
		expect(changedRevision.counter).toBe(1);
		expect(redone).toEqual(expected);
	} finally {
		await session.dispose();
	}
});

test("Worker legacy delete finalizes duration and restores it through history", async () => {
	const engine = await createWorkerHostEngine();
	const session = await engine.openSession({
		document: {
			...document,
			providers: {},
			scenes: [
				{
					sceneId: "route-scene",
					ownerFeatureId: "rimecut.timeline",
					payloadSchemaVersion: 1,
					payloadHash: "0".repeat(64),
					payload: routeScene(),
				},
			],
		},
	});
	try {
		const result = await session.executeEdit({
			kind: "timeline.delete",
			commandId: "delete-tail",
			expectedRevision: 0,
			sceneId: "route-scene",
			payload: { payloadVersion: 1, elementId: "c" },
		});
		expect(result.status).toBe("applied");
		expect((await session.snapshot()).timeline.durationMicroseconds).toBe(
			2_000_000,
		);
		await session.undoEdit();
		expect((await session.snapshot()).timeline.durationMicroseconds).toBe(1);
		await session.redoEdit();
		expect((await session.snapshot()).timeline.durationMicroseconds).toBe(
			2_000_000,
		);
	} finally {
		await session.dispose();
	}
});
