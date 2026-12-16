import { expect, test } from "bun:test";
import type { ProjectDocument } from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import fixture from "../../../../packages/api/__tests__/fixtures/headless-conformance.golden.json";
import {
	capabilitiesForWebCodec,
	createProviderAwareRuntime,
	createWebCodecRuntime,
	enforceRuntimeCodecPair,
} from "./provider-runtime";

const seed = fixture.document as ProjectDocument;

test("ProRes project locks select one Apple-native or public pair for mixed clips", () => {
	const project = {
		...seed,
		metadata: {
			...seed.metadata,
			host: { ...seed.metadata.host, platform: "windows" },
		},
		media: [
			{
				mediaId: "hevc",
				descriptorVersion: 1,
				metadata: { videoCodec: "hevc" },
			},
			{
				mediaId: "prores",
				descriptorVersion: 1,
				metadata: { videoCodec: "prores" },
			},
		],
		providers: {
			...seed.providers,
			"runtime.media.codec/v1": {
				providerId: "org.rimecut.native-windows",
				capabilityVersion: "v1",
			},
			"runtime.gpu.device/v1": {
				providerId: "org.rimecut.native-windows",
				capabilityVersion: "v1",
			},
			"compute.gyro.fusion/v1": {
				providerId: "com.example.gyro",
				capabilityVersion: "v1",
			},
		},
	};
	const windows = enforceRuntimeCodecPair(project);
	expect(windows.providers["runtime.media.codec/v1"].providerId).toBe(
		"org.rimecut.web-codec",
	);
	expect(windows.providers["runtime.gpu.device/v1"].providerId).toBe(
		"org.rimecut.web-gpu",
	);
	expect(windows.providers["compute.gyro.fusion/v1"].providerId).toBe(
		"com.example.gyro",
	);

	const apple = enforceRuntimeCodecPair({
		...project,
		metadata: {
			...project.metadata,
			host: { ...project.metadata.host, platform: "macos" },
		},
		providers: {
			...project.providers,
			"runtime.media.codec/v1": {
				providerId: "org.rimecut.web-codec",
				capabilityVersion: "v1",
			},
			"runtime.gpu.device/v1": {
				providerId: "org.rimecut.web-gpu",
				capabilityVersion: "v1",
			},
		},
	});
	expect(apple.providers["runtime.media.codec/v1"].providerId).toBe(
		"org.rimecut.native-apple",
	);
	expect(apple.providers["runtime.gpu.device/v1"].providerId).toBe(
		"org.rimecut.native-apple",
	);
});

test("ProRes pair override leaves projects without ProRes unchanged", () => {
	const project = {
		...seed,
		metadata: {
			...seed.metadata,
			host: { ...seed.metadata.host, platform: "windows" },
		},
		media: [
			{
				mediaId: "hevc",
				descriptorVersion: 1,
				metadata: { videoCodec: "hevc" },
			},
		],
		providers: {
			...seed.providers,
			"runtime.media.codec/v1": {
				providerId: "org.rimecut.native-windows",
				capabilityVersion: "v1",
			},
		},
	};
	expect(enforceRuntimeCodecPair(project).providers).toEqual(project.providers);
});

test("a project with Worker-owned providers selects the complete Public runtime before opening", async () => {
	const native = createInMemoryEngine({ capabilities: [] });
	const publicEngine = createInMemoryEngine();
	const document = {
		...seed,
		providers: {
			"compute.gyro.fusion/v1": {
				providerId: "org.rimecut.gyro",
				capabilityVersion: "v1",
			},
		},
	};
	let publicAcquisitions = 0;
	let nativeDisposals = 0;
	let publicDisposals = 0;
	const runtime = createProviderAwareRuntime(
		{
			engine: native,
			dispose() {
				nativeDisposals++;
			},
		},
		async () => {
			publicAcquisitions++;
			return {
				engine: publicEngine,
				dispose() {
					publicDisposals++;
				},
			};
		},
	);
	const session = await runtime.engine.openSession({ document });
	expect(native.listSessions()).toEqual([]);
	expect(publicEngine.listSessions()).toHaveLength(1);
	expect((await session.snapshot()).providers).toEqual(document.providers);
	expect(publicAcquisitions).toBe(1);
	await session.dispose();
	await runtime.dispose();
	expect(nativeDisposals).toBe(1);
	expect(publicDisposals).toBe(1);
});

test("a supported project stays on native and edit failure cannot trigger fallback", async () => {
	const native = createInMemoryEngine();
	let fallbackCalls = 0;
	const runtime = createProviderAwareRuntime(
		{ engine: native, dispose() {} },
		async () => {
			fallbackCalls++;
			throw new Error("unexpected public fallback");
		},
	);
	const session = await runtime.engine.openSession({
		document: { ...seed, providers: {} },
	});
	const rejected = await session.executeEdit({
		kind: "timeline.delete",
		commandId: "missing",
		expectedRevision: session.describe().revision.counter,
		sceneId: "missing",
		payload: { payloadVersion: 1, elementId: "missing" },
	});
	expect(rejected.status).toBe("failed");
	expect(native.listSessions()).toHaveLength(1);
	expect(fallbackCalls).toBe(0);
	await session.dispose();
	await runtime.dispose();
});

test("a persisted YOLO tracking model routes the session to the public runtime", async () => {
	// Tracking providers live in the worker-side catalog; the native engine
	// hosts no tracking capability. A document that persisted a non-LK
	// tracking model must open on the public runtime, or configureTracking
	// fails later with "preferred provider unavailable" (the exact defect
	// observed on reopened projects).
	const native = createInMemoryEngine({ capabilities: [] });
	const publicEngine = createInMemoryEngine();
	const document: ProjectDocument = {
		...seed,
		scenes: [
			{
				sceneId: "scene-yolo",
				ownerFeatureId: "core",
				payloadSchemaVersion: 1,
				payloadHash: "hash",
				payload: {
					tracks: {
						overlay: [],
						main: {
							id: "t-main",
							name: "Main",
							type: "video",
							elements: [
								{
									id: "el-yolo",
									type: "video",
									startTime: 0,
									duration: 240000,
									trimStart: 0,
									params: {
										"tracking.model": "yolov8n-track",
										"tracking.markersList": '[{"id":"m1"}]',
									},
								},
							],
							transitions: [],
							muted: false,
							hidden: false,
						},
						audio: [],
					},
				},
			},
		],
	};
	let publicAcquisitions = 0;
	const runtime = createProviderAwareRuntime(
		{ engine: native, dispose() {} },
		async () => {
			publicAcquisitions++;
			return { engine: publicEngine, dispose() {} };
		},
	);
	const session = await runtime.engine.openSession({ document });
	expect(publicAcquisitions).toBe(1);
	expect(native.listSessions()).toEqual([]);
	await session.dispose();
	await runtime.dispose();
});

test("a plain LK tracking document stays on native when native is otherwise sufficient", async () => {
	// Default LK markers do not require the worker catalog decision at open
	// time; the default provider set leases the LK tracker wherever the
	// session lives. No forced public fallback.
	const native = createInMemoryEngine();
	let fallbackCalls = 0;
	const document: ProjectDocument = {
		...seed,
		scenes: [
			{
				sceneId: "scene-lk",
				ownerFeatureId: "core",
				payloadSchemaVersion: 1,
				payloadHash: "hash",
				payload: {
					tracks: {
						overlay: [],
						main: {
							id: "t-main",
							name: "Main",
							type: "video",
							elements: [
								{
									id: "el-lk",
									type: "video",
									startTime: 0,
									duration: 240000,
									trimStart: 0,
									params: { "tracking.model": "lk" },
								},
							],
							transitions: [],
							muted: false,
							hidden: false,
						},
						audio: [],
					},
				},
			},
		],
	};
	const runtime = createProviderAwareRuntime(
		{ engine: native, dispose() {} },
		async () => {
			fallbackCalls++;
			return { engine: createInMemoryEngine(), dispose() {} };
		},
	);
	const session = await runtime.engine.openSession({ document });
	expect(fallbackCalls).toBe(0);
	expect(native.listSessions()).toHaveLength(1);
	await session.dispose();
	await runtime.dispose();
});

test("a stale YOLO model without live targets stays on native", async () => {
	// A leftover tracking.model param with no markers/regions never runs
	// tracking (the UI effect gates on targets.length > 0); routing such a
	// project to the public runtime needlessly swaps its render path
	// (observed 60->45fps decoder regression on exactly this shape).
	const native = createInMemoryEngine();
	let fallbackCalls = 0;
	const document: ProjectDocument = {
		...seed,
		scenes: [
			{
				sceneId: "scene-stale",
				ownerFeatureId: "core",
				payloadSchemaVersion: 1,
				payloadHash: "hash",
				payload: {
					tracks: {
						overlay: [],
						main: {
							id: "t-main",
							name: "Main",
							type: "video",
							elements: [
								{
									id: "el-stale",
									type: "video",
									startTime: 0,
									duration: 240000,
									trimStart: 0,
									params: { "tracking.model": "yolov8n-track" },
								},
							],
							transitions: [],
							muted: false,
							hidden: false,
						},
						audio: [],
					},
				},
			},
		],
	};
	const runtime = createProviderAwareRuntime(
		{ engine: native, dispose() {} },
		async () => {
			fallbackCalls++;
			return { engine: createInMemoryEngine(), dispose() {} };
		},
	);
	const session = await runtime.engine.openSession({ document });
	expect(fallbackCalls).toBe(0);
	expect(native.listSessions()).toHaveLength(1);
	await session.dispose();
	await runtime.dispose();
});

test("a YOLO model WITH markers routes to the public runtime", async () => {
	const native = createInMemoryEngine({ capabilities: [] });
	const publicEngine = createInMemoryEngine();
	const document: ProjectDocument = {
		...seed,
		scenes: [
			{
				sceneId: "scene-active",
				ownerFeatureId: "core",
				payloadSchemaVersion: 1,
				payloadHash: "hash",
				payload: {
					tracks: {
						overlay: [],
						main: {
							id: "t-main",
							name: "Main",
							type: "video",
							elements: [
								{
									id: "el-active",
									type: "video",
									startTime: 0,
									duration: 240000,
									trimStart: 0,
									params: {
										"tracking.model": "yolov8n-track",
										"tracking.markersList": '[{"id":"m1"}]',
									},
								},
							],
							transitions: [],
							muted: false,
							hidden: false,
						},
						audio: [],
					},
				},
			},
		],
	};
	let publicAcquisitions = 0;
	const runtime = createProviderAwareRuntime(
		{ engine: native, dispose() {} },
		async () => {
			publicAcquisitions++;
			return { engine: publicEngine, dispose() {} };
		},
	);
	const session = await runtime.engine.openSession({ document });
	expect(publicAcquisitions).toBe(1);
	expect(native.listSessions()).toEqual([]);
	await session.dispose();
	await runtime.dispose();
});

test("WebCodecs preserves authored native selections and never drops config", async () => {
	const engine = createInMemoryEngine();
	const original: ProjectDocument = {
		...seed,
		providers: {
			"runtime.media.codec/v1": {
				providerId: "org.rimecut.native-windows",
				capabilityVersion: "v1",
				config: { schemaVersion: 1, data: { preset: "hardware" } },
				opaqueExtension: { keep: true },
			},
			"runtime.gpu.device/v1": {
				providerId: "org.rimecut.native-windows",
				capabilityVersion: "v1",
			},
			"compute.panorama.stitch/v1": {
				providerId: "org.rimecut.panorama-direct",
				capabilityVersion: "v1",
			},
		},
	};
	const before = structuredClone(original);
	const runtime = createWebCodecRuntime({ engine, dispose() {} });
	const session = await runtime.engine.openSession({ document: original });
	const snapshot = await session.snapshot();
	expect(snapshot.providers["runtime.media.codec/v1"]).toEqual(
		original.providers["runtime.media.codec/v1"],
	);
	expect(snapshot.providers["runtime.gpu.device/v1"]).toEqual(
		original.providers["runtime.gpu.device/v1"],
	);
	expect(snapshot.providers["compute.panorama.stitch/v1"]).toEqual(
		original.providers["compute.panorama.stitch/v1"],
	);
	expect(snapshot.revision).toEqual(original.revision);
	expect(original).toEqual(before);
	await session.dispose();
	await runtime.dispose();
});

test("WebCodecs seeds its complete pair only when no codec lock is authored", async () => {
	const engine = createInMemoryEngine();
	const runtime = createWebCodecRuntime({ engine, dispose() {} });
	const session = await runtime.engine.openSession({
		document: { ...seed, providers: {} },
	});
	const snapshot = await session.snapshot();
	expect(snapshot.providers["runtime.media.codec/v1"]).toEqual({
		providerId: "org.rimecut.web-codec",
		capabilityVersion: "v1",
	});
	expect(snapshot.providers["runtime.gpu.device/v1"]).toEqual({
		providerId: "org.rimecut.web-gpu",
		capabilityVersion: "v1",
	});
	await session.dispose();
	await runtime.dispose();

	const nativeEngine = createInMemoryEngine();
	const nativeRuntime = createWebCodecRuntime({
		engine: nativeEngine,
		dispose() {},
	});
	const nativeSession = await nativeRuntime.engine.openSession({
		document: {
			...seed,
			providers: {
				"runtime.media.codec/v1": {
					providerId: "org.rimecut.native-windows",
					capabilityVersion: "v1",
				},
			},
		},
	});
	const nativeSnapshot = await nativeSession.snapshot();
	// A native half stays untouched; the Web route must not invent its
	// GPU partner from project data it did not author.
	expect(nativeSnapshot.providers["runtime.gpu.device/v1"]).toBeUndefined();
	await nativeSession.dispose();
	await nativeRuntime.dispose();
});

test("WebCodecs hides native surface while preserving the host bridge", () => {
	const filtered = capabilitiesForWebCodec([
		{
			capability: "runtime.media.codec/v1",
			providers: ["org.rimecut.native-windows", "org.rimecut.web-codec"],
		},
		{
			capability: "runtime.gpu.device/v1",
			providers: ["org.rimecut.native-windows", "org.rimecut.web-gpu"],
		},
		{
			capability: "host.render.native-surface/v1",
			providers: ["org.rimecut.native-windows"],
		},
		{
			capability: "runtime.native.bridge/v1",
			providers: ["org.rimecut.native-windows"],
		},
	]);
	expect(filtered.map(({ capability }) => capability)).toEqual([
		"runtime.media.codec/v1",
		"runtime.gpu.device/v1",
		"runtime.native.bridge/v1",
	]);
});

test("host preflight normalizes historic identities before choosing the runtime", async () => {
	const native = createInMemoryEngine({
		capabilities: [
			{
				capability: "compute.tracking.track/v1",
				providers: ["org.rimecut.tracking-yolov8n"],
			},
		],
	});
	const publicEngine = createInMemoryEngine();
	let publicAcquisitions = 0;
	const runtime = createProviderAwareRuntime(
		{ engine: native, dispose() {} },
		async () => {
			publicAcquisitions++;
			return { engine: publicEngine, dispose() {} };
		},
	);
	const document = {
		...seed,
		providers: {
			"compute.tracking.track/v1": {
				providerId: "com.rimecut.tracking-yolov8n",
				capabilityVersion: "v1",
			},
		},
	};
	const session = await runtime.engine.openSession({ document });
	expect(native.listSessions()).toHaveLength(1);
	expect(publicEngine.listSessions()).toEqual([]);
	expect(publicAcquisitions).toBe(0);
	expect(
		(await session.snapshot()).providers["compute.tracking.track/v1"],
	).toEqual({
		providerId: "org.rimecut.tracking-yolov8n",
		capabilityVersion: "v1",
	});
	await session.dispose();
	await runtime.dispose();
});

test("host preflight keeps project pins over user preferences", async () => {
	const native = createInMemoryEngine({
		capabilities: [
			{
				capability: "compute.tracking.track/v1",
				providers: ["org.rimecut.tracking"],
			},
		],
	});
	const publicEngine = createInMemoryEngine();
	let publicAcquisitions = 0;
	const runtime = createProviderAwareRuntime(
		{ engine: native, dispose() {} },
		async () => {
			publicAcquisitions++;
			return { engine: publicEngine, dispose() {} };
		},
	);
	const document = {
		...seed,
		providers: {
			"compute.tracking.track/v1": {
				providerId: "org.rimecut.tracking",
				capabilityVersion: "v1",
			},
		},
	};
	const session = await runtime.engine.openSession({
		document,
		userProviders: {
			"compute.tracking.track/v1": {
				providerId: "com.rimecut.tracking-yolov8n",
				capabilityVersion: "v1",
			},
		},
	});
	expect(native.listSessions()).toHaveLength(1);
	expect(publicAcquisitions).toBe(0);
	expect(
		(await session.snapshot()).providers["compute.tracking.track/v1"],
	).toEqual({
		providerId: "org.rimecut.tracking",
		capabilityVersion: "v1",
	});
	await session.dispose();
	await runtime.dispose();
});

test("a web-only host keeps authored native codec intent in the fallback snapshot", async () => {
	const native = createInMemoryEngine({
		capabilities: [
			{
				capability: "runtime.media.codec/v1",
				providers: ["org.rimecut.web-codec"],
			},
			{
				capability: "runtime.gpu.device/v1",
				providers: ["org.rimecut.web-gpu"],
			},
		],
	});
	const publicEngine = createInMemoryEngine();
	let publicAcquisitions = 0;
	const runtime = createProviderAwareRuntime(
		{ engine: native, dispose() {} },
		async () => {
			publicAcquisitions++;
			return { engine: publicEngine, dispose() {} };
		},
	);
	const authoredCodec = {
		providerId: "org.rimecut.native-windows",
		capabilityVersion: "v1",
		config: { schemaVersion: 1, data: { preset: "hardware" } },
		opaqueExtension: { keep: true },
	};
	const document = {
		...seed,
		providers: {
			"runtime.media.codec/v1": authoredCodec,
			"runtime.gpu.device/v1": {
				providerId: "org.rimecut.native-windows",
				capabilityVersion: "v1",
			},
		},
	};
	const session = await runtime.engine.openSession({
		document,
		// The user selected the Web backend, but the project pin wins the
		// request; the fallback must not rewrite authored project intent.
		userProviders: {
			"runtime.media.codec/v1": {
				providerId: "org.rimecut.web-codec",
				capabilityVersion: "v1",
			},
			"runtime.gpu.device/v1": {
				providerId: "org.rimecut.web-gpu",
				capabilityVersion: "v1",
			},
		},
	});
	expect(publicAcquisitions).toBe(1);
	expect(native.listSessions()).toEqual([]);
	const snapshot = await session.snapshot();
	expect(snapshot.providers["runtime.media.codec/v1"]).toEqual(authoredCodec);
	expect(snapshot.providers["runtime.gpu.device/v1"]).toEqual({
		providerId: "org.rimecut.native-windows",
		capabilityVersion: "v1",
	});
	await session.dispose();
	await runtime.dispose();
});
