import { beforeAll, expect, test } from "bun:test";
import {
	getCalibration,
	PANORAMA_OUTPUT_CAMERA_CONTRACT,
	type PanoramaStitchProvider,
	type PanoramaStitchPrepareContext,
} from "@rimecut/panorama-contract";
import { PanoramaContinuity } from "@rimecut/plugin-panorama/runtime";
import directModule, {
	packDirectCalibration,
} from "@rimecut/provider-panorama-direct";

beforeAll(async () => {
	await directModule.initWorker?.({
		assets: { resolve: (path) => path, read: async () => new ArrayBuffer(0) },
	});
});
import type { DecodedFrame } from "@rimecut/api/plugin";
import { createWorkerPanoramaContribution } from "./worker-panorama-runtime";

const rear = {
	kind: "external",
	source: {} as CanvasImageSource,
	width: 3840,
	height: 3840,
	timestamp: 1,
} satisfies DecodedFrame;

test("Worker panorama runtime emits a Direct stitch pass for dual-fisheye media", () => {
	const rearRequests: Array<{ mediaId: string; instanceKey?: string }> = [];
	const contribution = createWorkerPanoramaContribution(
		{
			params: {},
			mediaAsset: {
				id: "osv",
				name: "clip.OSV",
				panoramic: {
					projection: "fisheye",
					needsStitching: true,
					sourceDevice: "dji",
					trackCount: 2,
				},
			},
			panoramaOutputTapRequested: true,
			outputWidth: 3840,
			outputHeight: 1920,
			resolveParam: (_key, _time, fallback) => fallback,
			resolveDiscreteParam: (_key, _time, fallback) => fallback,
		},
		{
			getRearFrame: (mediaId, _timeSeconds, instanceKey) => {
				rearRequests.push({ mediaId, instanceKey });
				return rear;
			},
		},
	);
	const resolver = contribution.preTransformPassResolver;
	if (typeof resolver !== "function") throw new Error("resolver missing");
	const passes = resolver({
		localTime: 120_000,
		elementLocalTime: 120_000,
		instanceKey: "clip",
		sourceInstanceKey: "__scene:4:|clip",
		sourceTextureId: "front",
		sourcePtsUs: 1_000_000,
		sourceWidth: 3840,
		sourceHeight: 3840,
	});

	expect(passes).toHaveLength(2);
	expect(passes[0]).toMatchObject({
		shader: "panorama-direct",
		captureOnly: true,
		auxTextureId: "pano-rear:front",
	});
	expect(passes[1]).toMatchObject({
		shader: "panorama-direct",
		auxTextureId: "pano-rear:front",
	});
	expect(passes[0].captureId).toBeDefined();
	expect("captureId" in passes[1]).toBe(false);
	expect("captureOnly" in passes[1]).toBe(false);
	expect(passes[0].bindings?.calibration?.data).toEqual(
		packDirectCalibration({
			model: "equidistant",
			value: getCalibration("dji"),
		}),
	);
	// Front and rear come from one decoder owner session.
	expect(rearRequests).toEqual([
		{ mediaId: "osv", instanceKey: "__scene:4:|clip" },
	]);
});

test("Worker panorama runtime packs public gyro correction when stabilization is enabled", () => {
	const correction = [0.9, 0.1, 0.2, 0.3] as const;
	const contribution = createWorkerPanoramaContribution(
		{
			params: { "gyro.enabled": true },
			mediaAsset: {
				id: "osv",
				name: "clip.OSV",
				gyro: { hasQuaternions: true, frameReadoutTime: 12.5 },
				panoramic: {
					projection: "fisheye",
					needsStitching: true,
					sourceDevice: "dji",
					trackCount: 2,
				},
			},
			outputWidth: 3840,
			outputHeight: 1920,
			resolveParam: (_key, _time, fallback) => fallback,
			resolveDiscreteParam: (_key, _time, fallback) => fallback,
		},
		{
			getRearFrame: () => rear,
			getStabilizationCorrection: (_assetId, timestampUs, options) => {
				expect(timestampUs).toBe(1_000_000);
				expect(options.readoutTimeMs).toBe(12.5);
				return [...correction];
			},
		},
	);
	const resolver = contribution.preTransformPassResolver;
	if (typeof resolver !== "function") throw new Error("resolver missing");
	const [pass] = resolver({
		// localTime (output tick) deliberately differs from sourcePtsUs: the
		// gyro correction must key off the decoded sample PTS, matching the
		// preview leg's timestamp basis.
		localTime: 240_000,
		elementLocalTime: 240_000,
		instanceKey: "clip",
		sourceInstanceKey: "__scene:4:|clip",
		sourceTextureId: "front",
		sourcePtsUs: 1_000_000,
		sourceWidth: 3840,
		sourceHeight: 3840,
	});

	expect(pass.packedParams?.slice(6, 12)).toEqual([1, 0, ...correction]);
});

test("Worker panorama runtime does not mix regular rolling shutter with tracking stabilization", () => {
	let rollingOptions:
		| {
				readoutTimeMs: number;
				direction: number;
				sampleCount: number;
		  }
		| undefined;
	const contribution = createWorkerPanoramaContribution(
		{
			params: {
				"gyro.enabled": true,
				"gyro.rollingShutterEnabled": true,
			},
			mediaAsset: {
				id: "osv",
				name: "clip.OSV",
				gyro: { hasQuaternions: true, frameReadoutTime: 12.5 },
				panoramic: {
					projection: "fisheye",
					needsStitching: true,
					sourceDevice: "dji",
					trackCount: 2,
				},
			},
			outputWidth: 3840,
			outputHeight: 1920,
			resolveParam: (_key, _time, fallback) => fallback,
			resolveDiscreteParam: (_key, _time, fallback) => fallback,
		},
		{
			getRearFrame: () => rear,
			getStabilizationCorrection: () => [1, 0, 0, 0],
			getRollingShutterCorrections: (_assetId, _timestampUs, options) => {
				rollingOptions = options;
				return undefined;
			},
		},
	);
	const resolver = contribution.preTransformPassResolver;
	if (typeof resolver !== "function") throw new Error("resolver missing");
	resolver({
		localTime: 120_000,
		elementLocalTime: 120_000,
		instanceKey: "clip",
		sourceInstanceKey: "__scene:4:|clip",
		sourceTextureId: "front",
		sourcePtsUs: 1_000_000,
		sourceWidth: 3840,
		sourceHeight: 3840,
	});

	expect(rollingOptions).toMatchObject({
		readoutTimeMs: 12.5,
		direction: 0,
		sampleCount: 128,
	});
});

const legacyErpParams = {
	"gyro.enabled": true,
	"panorama.mode": "erp",
	"panorama.debugView": "erp1",
	"panorama.pan": 12,
	"panorama.tilt": 3,
	"panorama.roll": -4,
} as const;

test("Worker renders legacy erp1 values through canonical stabilized ERP2", () => {
	const correction = [0.9, 0.1, 0.2, 0.3] as const;
	const contribution = createWorkerPanoramaContribution(
		{
			params: legacyErpParams,
			mediaAsset: {
				id: "osv",
				gyro: { hasQuaternions: true, frameReadoutTime: 12.5 },
				panoramic: {
					projection: "fisheye",
					needsStitching: true,
					sourceDevice: "dji",
					trackCount: 2,
				},
			},
			outputWidth: 3840,
			outputHeight: 1920,
			resolveParam: (key, _time, fallback) =>
				typeof legacyErpParams[key as keyof typeof legacyErpParams] === "number"
					? (legacyErpParams[key as keyof typeof legacyErpParams] as number)
					: fallback,
			resolveDiscreteParam: (_key, _time, fallback) => fallback,
		},
		{
			getRearFrame: () => rear,
			getStabilizationCorrection: () => [...correction],
		},
	);
	const resolver = contribution.preTransformPassResolver;
	if (typeof resolver !== "function") throw new Error("resolver missing");
	const [pass] = resolver({
		localTime: 120_000,
		elementLocalTime: 120_000,
		instanceKey: "clip",
		sourceInstanceKey: "__scene:4:|clip",
		sourceTextureId: "front",
		sourcePtsUs: 1_000_000,
		sourceWidth: 3840,
		sourceHeight: 3840,
	});

	expect(pass.packedParams?.slice(6, 12)).toEqual([1, 0, ...correction]);
});

test.each([
	"nn-features",
	"opflow",
])("Worker %s prepare registers the exact rear sample it solved on", async (mode) => {
	const { createWorkerPanoramaPrepare } = await import(
		"./worker-panorama-runtime"
	);
	const prepared: Array<{
		auxTextureId?: string;
		mode?: string;
		previewSessionId?: string;
		colorCorrectionEnabled?: boolean;
		colorCorrectionMethod?: string;
		softAlphaMaskEnabled?: boolean;
		workerGpuPrograms?: boolean;
		decodedStereoFrames?: PanoramaStitchPrepareContext["decodedStereoFrames"];
	}> = [];
	const runtime = {
		stitchModes: [mode],
		isAvailable: () => true,
		prepareFrame: (ctx: PanoramaStitchPrepareContext) => {
			prepared.push({
				auxTextureId: ctx.frame?.auxTextureId,
				mode: ctx.requestedStitchMode,
				previewSessionId: ctx.frame?.previewSessionId,
				colorCorrectionEnabled: ctx.frame?.colorCorrectionEnabled,
				colorCorrectionMethod: ctx.frame?.colorCorrectionMethod,
				softAlphaMaskEnabled: ctx.frame?.softAlphaMaskEnabled,
				workerGpuPrograms: ctx.workerGpuPrograms,
				decodedStereoFrames: ctx.decodedStereoFrames,
			});
			return Promise.resolve();
		},
		dispose: () => Promise.resolve(),
	};
	const provider: PanoramaStitchProvider = {
		id: "org.example.adaptive",
		label: "adaptive",
		stitchModes: [mode],
		outputCameraContract: PANORAMA_OUTPUT_CAMERA_CONTRACT,
		renderPlacement: { realms: ["worker"] as const },
		createCalibration: () => ({ kind: "equirectangular" as const, packed: [] }),
		registerShaders: () => [],
		buildStitchPasses: () => [],
		buildRenderFrame: () => ({ passes: [] }),
	};
	const registrations: Array<{ id: string; frame: DecodedFrame }> = [];
	const prepare = createWorkerPanoramaPrepare({
		providers: {
			modes: new Map([[mode, { provider, runtime }]]),
			providers: [provider],
			shaders: [],
			initializeRuntimes: () => Promise.resolve(),
			resetRuntimes: () => Promise.resolve(),
			dispose: () => Promise.resolve(),
		},
		runtime: {
			getRearFrame: () => rear,
			supportsGpuPrograms: () => true,
		},
		continuity: new PanoramaContinuity(),
	});
	await prepare({
		instanceKey: "clip",
		sourceInstanceKey: "clip",
		previewSessionId: "worker-preview-attachment",
		surfaceId: "preview",
		mediaAsset: {
			id: "asset",
			panoramic: { projection: "fisheye", needsStitching: true },
		},
		params: {
			"panorama.stitchMode": mode,
			"panorama.colorCorrection.enabled": true,
			"panorama.colorCorrection.method": "disflow",
			"panorama.opflow.colorCorrection.enabled": true,
			"panorama.opflow.colorCorrection.method": "existing",
			"panorama.nn-features.softAlphaMask.enabled": true,
		},
		localTime: 1,
		elementLocalTime: 1,
		sourcePtsUs: 1_000_000,
		sourceTextureId: "video",
		sourceWidth: 2880,
		sourceHeight: 2880,
		outputWidth: 2880,
		outputHeight: 2880,
		frameIndex: 7,
		resolveParam: (_key: string, _time: number, fallback: number) => fallback,
		resolveDiscreteParam: (
			_key: string,
			_time: number,
			fallback: string | boolean | number,
		) => fallback,
		registerPrepareTexture: (texture: { id: string; frame: DecodedFrame }) => {
			registrations.push(texture);
		},
	} as never);
	expect(registrations).toEqual([{ id: "pano-rear:video", frame: rear }]);
	expect(prepared).toEqual([
		{
			auxTextureId: "pano-rear:video",
			mode,
			previewSessionId: "worker-preview-attachment",
			colorCorrectionEnabled: true,
			colorCorrectionMethod: mode === "opflow" ? "existing" : "disflow",
			softAlphaMaskEnabled: mode === "nn-features",
			workerGpuPrograms: true,
			decodedStereoFrames: undefined,
		},
	]);
});

test("worker panorama contribution renders single-channel FOV keyframes and >720° rotation without throwing", async () => {
	const { initializePanoramaCameraGeometry } = await import(
		"@rimecut/provider-panorama-direct"
	);
	await initializePanoramaCameraGeometry();
	const contribution = createWorkerPanoramaContribution(
		{
			mediaAsset: {
				id: "asset-360",
				panoramic: { projection: "equirectangular", needsStitching: false },
			},
			// Simulate a saved project where single-channel FOV keyframing left static
			// params with Little Planet HFOV and zero distortion plus multi-turn pan.
			params: {
				"panorama.mode": "little-planet",
				"panorama.fov": 311.26221411633003,
				"panorama.distortion": 0,
				"panorama.pan": 1080,
			},
			outputWidth: 1920,
			outputHeight: 1080,
			resolveParam: (key: string, time: number, fallback: number) => {
				if (key === "panorama.fov")
					return time === 0 ? 311.26221411633003 : 370;
				if (key === "panorama.distortion") return 0;
				if (key === "panorama.pan") return time === 0 ? 725 : 1080;
				return fallback;
			},
			resolveDiscreteParam: (
				_key: string,
				_time: number,
				fallback: string | boolean | number,
			) => fallback,
		} as never,
		{ getRearFrame: () => null },
	);
	expect(contribution.preTransformPassResolver).toBeDefined();
	for (const elementLocalTime of [0, 120_000]) {
		const passes = contribution.preTransformPassResolver?.({
			localTime: elementLocalTime,
			elementLocalTime,
			instanceKey: "clip",
			sourceInstanceKey: "clip",
			sourceTextureId: "video",
			sourcePtsUs: 0,
			sourceWidth: 3840,
			sourceHeight: 1920,
		});
		expect(passes).toHaveLength(1);
		// Pan angle in radians at uniform slot [2] preserves >720° rotation verbatim.
		const expectedPanRad =
			((elementLocalTime === 0 ? 725 : 1080) * Math.PI) / 180;
		expect(passes?.[0]?.packedParams?.[2]).toBeCloseTo(expectedPanRad, 8);
	}
});

test("Worker panorama contribution uses sourceFrame.pairedRear for isolated export sessions without querying global videoCache", () => {
	let rearLookupCalls = 0;
	const frontVideoFrame = {
		displayWidth: 3840,
		displayHeight: 3840,
		timestamp: 1_000_000,
	} as unknown as VideoFrame;
	const rearVideoFrame = {
		displayWidth: 3840,
		displayHeight: 3840,
		timestamp: 1_000_000,
	} as unknown as VideoFrame;
	const exportRear: DecodedFrame = {
		kind: "video-frame",
		source: rearVideoFrame,
		width: 3840,
		height: 3840,
		timestamp: 1,
	};
	const contribution = createWorkerPanoramaContribution(
		{
			params: {},
			mediaAsset: {
				id: "osv",
				name: "clip.OSV",
				panoramic: {
					projection: "fisheye",
					needsStitching: true,
					sourceDevice: "dji",
					trackCount: 2,
				},
			},
			outputWidth: 3840,
			outputHeight: 1920,
			resolveParam: (_key, _time, fallback) => fallback,
			resolveDiscreteParam: (_key, _time, fallback) => fallback,
		},
		{
			getRearFrame: () => {
				rearLookupCalls += 1;
				return null;
			},
		},
	);
	const resolver = contribution.preTransformPassResolver;
	if (typeof resolver !== "function") throw new Error("resolver missing");

	const passes = resolver({
		sourceFrame: {
			kind: "video-frame",
			source: frontVideoFrame,
			width: 3840,
			height: 3840,
			timestamp: 1,
			pairedRear: exportRear,
		},
		localTime: 120_000,
		elementLocalTime: 120_000,
		instanceKey: "clip",
		sourceInstanceKey: "__scene:9:|clip",
		sourceTextureId: "front",
		sourcePtsUs: 1_000_000,
		sourceWidth: 3840,
		sourceHeight: 3840,
	});

	expect(rearLookupCalls).toBe(0);
	expect(passes).toHaveLength(1);
	expect(passes[0]).toMatchObject({
		shader: "panorama-direct",
		auxTextureId: "pano-rear:front",
		auxTextureSource: exportRear,
	});

	// Placeholder (null) or explicitly single-track (pairedRear: null) front samples
	// must not pull a mismatched rear frame from the shared preview cache.
	let fallbackRearCalls = 0;
	const staleFallbackContribution = createWorkerPanoramaContribution(
		{
			params: {},
			mediaAsset: {
				id: "osv",
				name: "clip.OSV",
				panoramic: {
					projection: "fisheye",
					needsStitching: true,
					sourceDevice: "dji",
					trackCount: 2,
				},
			},
			outputWidth: 3840,
			outputHeight: 1920,
			resolveParam: (_key, _time, fallback) => fallback,
			resolveDiscreteParam: (_key, _time, fallback) => fallback,
		},
		{
			getRearFrame: () => {
				fallbackRearCalls += 1;
				return rear;
			},
		},
	);
	const staleResolver = staleFallbackContribution.preTransformPassResolver;
	if (typeof staleResolver !== "function") throw new Error("resolver missing");

	const placeholderPasses = staleResolver({
		sourceFrame: null,
		localTime: 120_000,
		elementLocalTime: 120_000,
		instanceKey: "clip",
		sourceInstanceKey: "__scene:9:|clip",
		sourceTextureId: "front",
		sourcePtsUs: 1_000_000,
		sourceWidth: 3840,
		sourceHeight: 3840,
	});
	expect(fallbackRearCalls).toBe(0);
	expect(placeholderPasses).toEqual([]);

	const missingRearPasses = staleResolver({
		sourceFrame: {
			kind: "video-frame",
			source: frontVideoFrame,
			width: 3840,
			height: 3840,
			timestamp: 1,
			pairedRear: null,
		},
		localTime: 120_000,
		elementLocalTime: 120_000,
		instanceKey: "clip",
		sourceInstanceKey: "__scene:9:|clip",
		sourceTextureId: "front",
		sourcePtsUs: 1_000_000,
		sourceWidth: 3840,
		sourceHeight: 3840,
	});
	expect(fallbackRearCalls).toBe(0);
	expect(missingRearPasses).toEqual([]);
});

test("Worker panorama prepare forwards sourceFrame.pairedRear and decodedStereoFrames for isolated exports", async () => {
	const { createWorkerPanoramaPrepare } = await import(
		"./worker-panorama-runtime"
	);
	let rearLookupCalls = 0;
	const frontVideoFrame = {
		displayWidth: 2880,
		displayHeight: 2880,
		timestamp: 1_000_000,
	} as unknown as VideoFrame;
	const rearVideoFrame = {
		displayWidth: 2880,
		displayHeight: 2880,
		timestamp: 1_000_000,
	} as unknown as VideoFrame;
	const exportRear: DecodedFrame = {
		kind: "video-frame",
		source: rearVideoFrame,
		width: 2880,
		height: 2880,
		timestamp: 1,
	};
	const prepared: Array<{
		auxTextureId?: string;
		hasSecondaryFrame?: boolean;
		decodedStereoFrames?: PanoramaStitchPrepareContext["decodedStereoFrames"];
	}> = [];
	const runtime = {
		stitchModes: ["nn-features"],
		isAvailable: () => true,
		prepareFrame: (ctx: PanoramaStitchPrepareContext) => {
			prepared.push({
				auxTextureId: ctx.frame?.auxTextureId,
				hasSecondaryFrame: ctx.frame?.hasSecondaryFrame,
				decodedStereoFrames: ctx.decodedStereoFrames,
			});
			return Promise.resolve();
		},
		dispose: () => Promise.resolve(),
	};
	const provider: PanoramaStitchProvider = {
		id: "org.example.adaptive",
		label: "adaptive",
		stitchModes: ["nn-features"],
		outputCameraContract: PANORAMA_OUTPUT_CAMERA_CONTRACT,
		renderPlacement: { realms: ["worker"] as const },
		createCalibration: () => ({ kind: "equirectangular" as const, packed: [] }),
		registerShaders: () => [],
		buildStitchPasses: () => [],
		buildRenderFrame: () => ({ passes: [] }),
	};
	const registrations: Array<{ id: string; frame: DecodedFrame }> = [];
	const prepare = createWorkerPanoramaPrepare({
		providers: {
			modes: new Map([["nn-features", { provider, runtime }]]),
			providers: [provider],
			shaders: [],
			initializeRuntimes: () => Promise.resolve(),
			resetRuntimes: () => Promise.resolve(),
			dispose: () => Promise.resolve(),
		},
		runtime: {
			getRearFrame: () => {
				rearLookupCalls += 1;
				return null;
			},
			supportsGpuPrograms: () => true,
		},
		continuity: new PanoramaContinuity(),
	});

	await prepare({
		sourceFrame: {
			kind: "video-frame",
			source: frontVideoFrame,
			width: 2880,
			height: 2880,
			timestamp: 1,
			pairedRear: exportRear,
		},
		sourceVideoFrame: frontVideoFrame,
		instanceKey: "clip",
		sourceInstanceKey: "__scene:9:|clip",
		surfaceId: "__scene:9:",
		mediaAsset: {
			id: "asset",
			panoramic: { projection: "fisheye", needsStitching: true },
		},
		params: {
			"panorama.stitchMode": "nn-features",
		},
		localTime: 120_000,
		elementLocalTime: 120_000,
		sourcePtsUs: 1_000_000,
		sourceTextureId: "video",
		sourceWidth: 2880,
		sourceHeight: 2880,
		outputWidth: 2880,
		outputHeight: 2880,
		frameIndex: 11,
		resolveParam: (_key: string, _time: number, fallback: number) => fallback,
		resolveDiscreteParam: (
			_key: string,
			_time: number,
			fallback: string | boolean | number,
		) => fallback,
		registerPrepareTexture: (texture: { id: string; frame: DecodedFrame }) => {
			registrations.push(texture);
		},
	} as never);

	expect(rearLookupCalls).toBe(0);
	expect(registrations).toEqual([{ id: "pano-rear:video", frame: exportRear }]);
	expect(prepared).toEqual([
		{
			auxTextureId: "pano-rear:video",
			hasSecondaryFrame: true,
			decodedStereoFrames: [frontVideoFrame, rearVideoFrame],
		},
	]);
});
