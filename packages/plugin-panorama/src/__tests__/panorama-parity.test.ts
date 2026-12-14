import { beforeAll, describe, expect, it } from "bun:test";
import { PUBLIC_GYRO_METHOD_CATALOG } from "@rimecut/gyro-contract";
import type {
	DecodedFrame,
	PluginHostServices,
	RollingShutterCorrectionOptions,
	StabilizerCorrectionOptions,
	TexturePipelineService,
} from "@rimecut/api";
import type { PanoramaRenderFrameContext } from "@rimecut/panorama-contract";
import panoramaFeature, { __setStitchProviderForTest } from "../index";
import {
	directPanoramaStitchProvider,
	initializePanoramaCameraGeometry,
	PANORAMA_DIRECT_SHADER_ID,
} from "@rimecut/provider-panorama-direct";

const calibration = {
	projectionModel: "double-sphere" as const,
	primary: {
		fx: 681.4980809,
		fy: 682.1175935,
		cx: 1445.731971,
		cy: 1444.255762,
		xi: -0.1246412611,
		alpha: 0.5654061503,
		radialDistortion: [],
		tangentialDistortion: [],
		calibWidth: 2880,
		calibHeight: 2880,
	},
	secondary: {
		fx: 656.7849642,
		fy: 655.7019232,
		cx: 1440.939016,
		cy: 1443.330892,
		xi: -0.1533180346,
		alpha: 0.5574571674,
		radialDistortion: [],
		tangentialDistortion: [],
		calibWidth: 2880,
		calibHeight: 2880,
	},
	secondaryToPrimaryQ: [-0.008, -0.001, 0.999, -0.017] as [
		number,
		number,
		number,
		number,
	],
	primaryWorldToCameraQ: [1, 0, 0, 0] as [number, number, number, number],
	secondaryWorldToCameraQ: [-0.008, -0.001, 0.999, -0.017] as [
		number,
		number,
		number,
		number,
	],
};

function readCalibrationData(pass: Record<string, unknown>): number[] {
	const bindings = pass.bindings as
		| { calibration?: { data?: unknown } }
		| undefined;
	const data = bindings?.calibration?.data;
	if (
		!Array.isArray(data) ||
		!data.every((value) => typeof value === "number")
	) {
		throw new Error("calibration data must be numeric");
	}
	return data;
}

function resolvePanoramaPasses({
	params,
	mediaAsset,
	rear,
	correction = [0.4991775, -0.09536230000000001, 0.189143, -0.3076861] as [
		number,
		number,
		number,
		number,
	],
	onGetCorrection,
	rollingShutterCorrections,
	onGetRollingShutterCorrection,
	onCorrectionTimestamp,
	onRollingShutterTimestamp,
	sourcePtsUs = 1_000_000,
	spherePreview = false,
	onDirectFrame,
}: {
	params: Record<string, unknown>;
	mediaAsset: Record<string, unknown>;
	rear: TexImageSource;
	correction?: [number, number, number, number];
	onGetCorrection?: (options: StabilizerCorrectionOptions) => void;
	rollingShutterCorrections?: number[];
	onGetRollingShutterCorrection?: (
		options: RollingShutterCorrectionOptions,
	) => void;
	onCorrectionTimestamp?: (timestampUs: number) => void;
	onRollingShutterTimestamp?: (timestampUs: number) => void;
	sourcePtsUs?: number;
	spherePreview?: boolean;
	onDirectFrame?: (context: PanoramaRenderFrameContext) => void;
}): Record<string, unknown>[] {
	const texture: TexturePipelineService = {
		getDualTrackFrame: () => ({
			rear: {
				kind: "external",
				source: rear,
				width: 2880,
				height: 2880,
				timestamp: 1,
			},
		}),
		getExactFrame: async () => null,
	};
	const selectedProvider = directPanoramaStitchProvider;
	const recordingProvider = {
		...directPanoramaStitchProvider,
		buildRenderFrame: (context: PanoramaRenderFrameContext) => {
			onDirectFrame?.(context);
			return directPanoramaStitchProvider.buildRenderFrame(context);
		},
	};
	// Both consumers see the same inputs while the inspector takes the Direct route.
	const statefulProvider = {
		...directPanoramaStitchProvider,
		stitchModes: ["nn-features"] as const,
		buildRenderFrame: () => ({ passes: [] }),
	};
	const registeredProviders = spherePreview
		? [statefulProvider, recordingProvider]
		: [recordingProvider];
	__setStitchProviderForTest(selectedProvider);
	panoramaFeature.init?.({
		platform: "windows",
		compositor: {} as never,
		capabilities: {
			get: (capability) =>
				capability === "compute.panorama.stitch/v1"
					? selectedProvider
					: undefined,
			getAll: () => registeredProviders,
			list: () => ["compute.panorama.stitch/v1"],
		},
		texture,
		stabilizer: {
			getCorrection: (_assetId, timestampUs, options) => {
				onCorrectionTimestamp?.(timestampUs);
				onGetCorrection?.(options);
				return correction;
			},
			getRollingShutterCorrections: (_assetId, timestampUs, options) => {
				onRollingShutterTimestamp?.(timestampUs);
				onGetRollingShutterCorrection?.(options);
				return rollingShutterCorrections;
			},
		},
	} as PluginHostServices);
	const handler = panoramaFeature
		.getHandlers()
		.find((candidate) => candidate.point === "render.frame");
	if (!handler || handler.point !== "render.frame")
		throw new Error("render.frame handler missing");
	const contribution = handler.handle({
		panoramaSphereRequested: spherePreview,
		params,
		mediaAsset,
		outputWidth: 3840,
		outputHeight: 1920,
		resolveParam: (_key, _time, fallback) => fallback,
		resolveDiscreteParam: (_key, _time, fallback) => fallback,
	});
	if (
		contribution instanceof Promise ||
		!("preTransformPassResolver" in contribution)
	) {
		throw new Error("panorama pass resolver missing");
	}
	return (
		contribution.preTransformPassResolver as (input: {
			localTime: number;
			elementLocalTime: number;
			instanceKey: string;
			sourceInstanceKey: string;
			sourceTextureId: string;
			sourceFrame: DecodedFrame;
			sourcePtsUs: number;
			sourceWidth: number;
			sourceHeight: number;
			exact: boolean;
		}) => Record<string, unknown>[]
	)({
		localTime: 120_000,
		elementLocalTime: 120_000,
		instanceKey: "clip",
		sourceInstanceKey: "__scene:7:|clip",
		sourceTextureId: "front",
		sourceFrame: {
			kind: "external",
			source: rear,
			width: 2880,
			height: 2880,
			timestamp: sourcePtsUs / 1_000_000,
			pairedRear: {
				kind: "external",
				source: rear,
				width: 2880,
				height: 2880,
				timestamp: sourcePtsUs / 1_000_000,
			},
		},
		sourcePtsUs,
		sourceWidth: 2880,
		sourceHeight: 2880,
		exact: false,
	});
}
function firstPass(passes: Record<string, unknown>[]): Record<string, unknown> {
	const pass = passes.find((candidate) => candidate.captureOnly !== true);
	if (!pass) throw new Error("Expected a panorama presentation pass");
	return pass;
}

describe("Panorama Feature Module render.frame", () => {
	beforeAll(initializePanoramaCameraGeometry);

	it("inspector explicitly resolves public Direct with Adaptive active and samples host correction at decoded PTS", () => {
		const frames: PanoramaRenderFrameContext[] = [];
		const correctionTimestamps: number[] = [];
		const rsTimestamps: number[] = [];
		const passes = resolvePanoramaPasses({
			spherePreview: true,
			onDirectFrame: (context) => frames.push(context),
			onCorrectionTimestamp: (timestamp) =>
				correctionTimestamps.push(timestamp),
			onRollingShutterTimestamp: (timestamp) => rsTimestamps.push(timestamp),
			sourcePtsUs: 4_960_000,
			rear: {} as TexImageSource,
			rollingShutterCorrections: Array.from({ length: 128 * 4 }, (_, i) =>
				i % 4 === 0 ? 1 : 0,
			),
			params: {
				"panorama.mode": "avm",
				"panorama.stitchMode": "nn-features",
				"panorama.pan": 90,
				"panorama.tilt": 30,
				"gyro.enabled": true,
				"gyro.rollingShutterEnabled": true,
				"gyro.frameReadoutTime": 10,
			},
			mediaAsset: {
				id: "inspector-pano",
				panoramic: { needsStitching: true, sourceDevice: "custom-fisheye" },
				gyro: { hasImu: true, dualLensCalibration: calibration },
			},
		});
		expect(frames).toHaveLength(1);
		expect(
			frames.every((frame) => frame.requestedStitchMode === "direct"),
		).toBe(true);
		expect(frames[0]).toMatchObject({
			instanceKey: "clip",
			sourceTextureId: "front",
			sourcePtsUs: 4_960_000,
			rearPtsUs: 4_960_000,
			projection: { mode: "erp", fov: 360, pan: 0, tilt: 0, roll: 0 },
			// The provider owns output-density passes; the host supplies the
			// scene output size, not the decoded source size (2880 square).
			outputWidth: 1024,
			outputHeight: 512,
		});
		expect(correctionTimestamps).toEqual([4_960_000]);
		expect(rsTimestamps).toEqual([4_960_000]);
		expect(passes).toHaveLength(1);
		expect(passes[0]).toMatchObject({
			shader: PANORAMA_DIRECT_SHADER_ID,
			captureOnly: true,
		});
		expect(passes.every((pass) => !("backend" in pass))).toBe(true);
	});
	it("uses injected texture and stabilizer services for double-sphere stitching", () => {
		const rear = {} as TexImageSource;
		const passes = resolvePanoramaPasses({
			rear,
			params: {
				"panorama.mode": "little-planet",
				"gyro.enabled": true,
				"panorama.pan": 12,
				"panorama.tilt": -3,
				"panorama.roll": 4,
			},
			mediaAsset: {
				id: "pano-asset",
				panoramic: { needsStitching: true, sourceDevice: "custom-fisheye" },
				gyro: { hasImu: true, dualLensCalibration: calibration },
			},
		});
		const pass = firstPass(passes);
		expect("captureId" in pass).toBe(false);
		expect("captureOnly" in pass).toBe(false);
		const packed = pass.packedParams as number[];
		const calibrationData = readCalibrationData(pass);

		expect(pass.shader).toBe(PANORAMA_DIRECT_SHADER_ID);
		expect(pass.auxTextureSource).toMatchObject({
			kind: "external",
			source: rear,
		});
		expect(packed.slice(8, 12)).toEqual([
			0.4991775, -0.09536230000000001, 0.189143, -0.3076861,
		]);
		expect(packed[2]).toBeCloseTo((12 * Math.PI) / 180);
		expect(calibrationData).toHaveLength(102);
		expect(calibrationData[0]).toBe(2);
		expect(calibrationData.slice(65, 74)).toEqual([-1, 0, 0, 0, 1, 0, 0, 0, 1]);
		expect(calibrationData.slice(74, 83)).toEqual([-1, 0, 0, 0, 1, 0, 0, 0, 1]);
		expect(calibrationData[101]).toBe(-1);
	});

	it("renders legacy ERP1 project values through the canonical ERP2 presentation", () => {
		const passes = resolvePanoramaPasses({
			rear: {} as TexImageSource,
			params: {
				"panorama.mode": "erp",
				"panorama.debugView": "erp1",
				"panorama.pan": 75,
				"panorama.tilt": 30,
				"panorama.roll": -20,
			},
			mediaAsset: {
				id: "fisheye-asset",
				panoramic: { needsStitching: true, sourceDevice: "custom-fisheye" },
				gyro: { hasImu: true },
			},
		});
		const packed = firstPass(passes).packedParams as number[];
		expect(packed[2]).toBeCloseTo((75 * Math.PI) / 180);
		expect(packed[3]).toBeCloseTo((30 * Math.PI) / 180);
		expect(packed[4]).toBeCloseTo((-20 * Math.PI) / 180);
		expect(packed[5]).toBe(4);
	});

	it("keeps equidistant and MEI sources on the track-local relative basis", () => {
		const absoluteCalibration = {
			projectionModel: "mei" as const,
			primary: {
				fx: 1440,
				fy: 1200,
				cx: 1440,
				cy: 1440,
				xi: 0.5,
				radialDistortion: [0.1, 0.01, 0.001],
				tangentialDistortion: [0.003, 0.004],
				calibWidth: 2880,
				calibHeight: 2880,
			},
			secondary: {
				fx: 1440,
				fy: 1300,
				cx: 1440,
				cy: 1440,
				xi: 0.5,
				radialDistortion: [0.2, 0.02, 0.002],
				tangentialDistortion: [0.005, 0.006],
				calibWidth: 2880,
				calibHeight: 2880,
			},
			secondaryToPrimaryQ: [1, 0, 0, 0] as [number, number, number, number],
			primaryWorldToCameraQ: [Math.SQRT1_2, 0, 0, Math.SQRT1_2] as [
				number,
				number,
				number,
				number,
			],
			secondaryWorldToCameraQ: [Math.SQRT1_2, Math.SQRT1_2, 0, 0] as [
				number,
				number,
				number,
				number,
			],
		};
		const pass = firstPass(
			resolvePanoramaPasses({
				rear: {} as TexImageSource,
				params: { "panorama.mode": "erp" },
				mediaAsset: {
					id: "dji-asset",
					panoramic: { needsStitching: true, sourceDevice: "dji" },
					gyro: { hasImu: false, dualLensCalibration: absoluteCalibration },
				},
			}),
		);
		const calibrationData = readCalibrationData(pass);
		expect(calibrationData.slice(38, 47)).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
		expect(calibrationData.slice(47, 56)).toEqual([
			-1, 0, 0, 0, 1, 0, 0, 0, -1,
		]);
	});

	it("forwards target basis to center and rolling-shutter corrections", () => {
		const halfSqrt = Math.SQRT1_2;
		let centerOptions: StabilizerCorrectionOptions | undefined;
		let rollingOptions: RollingShutterCorrectionOptions | undefined;
		resolvePanoramaPasses({
			rear: {} as TexImageSource,
			params: {
				"panorama.mode": "erp",
				"gyro.enabled": true,
				"gyro.rollingShutterEnabled": true,
				"gyro.frameReadoutTime": 10,
			},
			mediaAsset: {
				id: "mei-stabilization",
				panoramic: { needsStitching: true, sourceDevice: "custom-fisheye" },
				gyro: {
					hasImu: true,
					frameReadoutTime: 10,
					dualLensCalibration: {
						projectionModel: "mei",
						primary: calibration.primary,
						secondary: calibration.secondary,
						secondaryToPrimaryQ: [1, 0, 0, 0],
						targetBasis: [halfSqrt, 0, halfSqrt, 0],
					},
				},
			},
			onGetCorrection: (options) => {
				centerOptions = options;
			},
			onGetRollingShutterCorrection: (options) => {
				rollingOptions = options;
			},
			rollingShutterCorrections: new Array(128 * 4).fill(0),
		});

		expect(centerOptions?.targetBasis).toBeDefined();
		expect(rollingOptions?.targetBasis).toEqual(centerOptions?.targetBasis);
		expect(centerOptions?.targetBasis?.[0]).toBeCloseTo(halfSqrt);
		expect(centerOptions?.targetBasis?.[2]).toBeCloseTo(halfSqrt);
	});

	it("forwards the same RIMV MEI basis to center and rolling-shutter corrections", () => {
		const halfSqrt = Math.SQRT1_2;
		let centerOptions: StabilizerCorrectionOptions | undefined;
		let rollingOptions: RollingShutterCorrectionOptions | undefined;
		resolvePanoramaPasses({
			rear: {} as TexImageSource,
			params: {
				"panorama.mode": "erp",
				"gyro.enabled": true,
				"gyro.rollingShutterEnabled": true,
				"gyro.frameReadoutTime": 10,
			},
			mediaAsset: {
				id: "rimv-mei-stabilization",
				panoramic: { needsStitching: true, sourceDevice: "rimelynx" },
				gyro: {
					hasImu: true,
					frameReadoutTime: 10,
					dualLensCalibration: {
						projectionModel: "mei",
						primary: calibration.primary,
						secondary: calibration.secondary,
						secondaryToPrimaryQ: [1, 0, 0, 0],
						primaryWorldToCameraQ: [halfSqrt, 0, halfSqrt, 0],
						secondaryWorldToCameraQ: [1, 0, 0, 0],
					},
				},
			},
			onGetCorrection: (options) => {
				centerOptions = options;
			},
			onGetRollingShutterCorrection: (options) => {
				rollingOptions = options;
			},
			rollingShutterCorrections: new Array(128 * 4).fill(0),
		});

		expect(centerOptions?.targetBasis).toBeDefined();
		expect(rollingOptions?.targetBasis).toEqual(centerOptions?.targetBasis);
		expect(centerOptions?.targetBasis?.[0]).toBeCloseTo(halfSqrt);
		expect(centerOptions?.targetBasis?.[2]).toBeCloseTo(halfSqrt);
	});

	it("keeps direct stitching and rolling-shutter correction on the same frame", () => {
		let correctionTimestamp: number | undefined;
		let rollingTimestamp: number | undefined;
		let rollingOptions: RollingShutterCorrectionOptions | undefined;
		const rollingCorrections = new Array(128).fill(0.25);
		const passes = resolvePanoramaPasses({
			sourcePtsUs: 966_667,
			params: {
				"panorama.mode": "little-planet",
				"panorama.stitchMode": "direct",
				"gyro.enabled": true,
				"gyro.rollingShutterEnabled": true,
				"gyro.frameReadoutTime": 12.5,
				"gyro.frameReadoutDirection": "top-to-bottom",
			},
			mediaAsset: {
				id: "rolling-pano",
				panoramic: { needsStitching: true, sourceDevice: "dji" },
				gyro: {
					hasQuaternions: true,
					frameReadoutTime: 12.5,
					frameReadoutDirection: "top-to-bottom",
				},
			},
			correction: [0.9, 0.1, 0.2, 0.3],
			onCorrectionTimestamp: (timestampUs) => {
				correctionTimestamp = timestampUs;
			},
			onRollingShutterTimestamp: (timestampUs) => {
				rollingTimestamp = timestampUs;
			},
			onGetRollingShutterCorrection: (options) => {
				rollingOptions = options;
			},
			rollingShutterCorrections: rollingCorrections,
		});

		const pass = firstPass(passes);
		expect(correctionTimestamp).toBe(966_667);
		expect(rollingTimestamp).toBe(966_667);
		expect(rollingOptions).toMatchObject({
			readoutTimeMs: 12.5,
			direction: 0,
			sampleCount: 128,
		});
		expect(pass.shader).toBe(PANORAMA_DIRECT_SHADER_ID);
		expect(pass.auxTextureSource).toBeDefined();
		expect((pass.packedParams as number[]).slice(6, 12)).toEqual([
			1, 0, 0.9, 0.1, 0.2, 0.3,
		]);
		expect(
			(pass.bindings as { calibration: { data: number[] } }).calibration.data,
		).toHaveLength(102 + 128);
	});

	it("detects persisted panorama sources and inserts a 2:1 ERP clip", () => {
		const handlers = panoramaFeature.getHandlers();
		const probe = handlers.find(
			(candidate) => candidate.point === "media.probe",
		);
		const insert = handlers.find(
			(candidate) => candidate.point === "media.insertClip",
		);
		if (!probe || probe.point !== "media.probe") {
			throw new Error("media.probe handler missing");
		}
		if (!insert || insert.point !== "media.insertClip") {
			throw new Error("media.insertClip handler missing");
		}
		const probeContribution = probe.handle({
			id: "persisted-insv",
			source: {
				kind: "app-container-path",
				path: "/app/media/1780000000000_VID_001.insv",
			},
			width: 2880,
			height: 2880,
			duration: 10,
			mediaType: "video",
		});
		if (probeContribution instanceof Promise) {
			throw new Error("media.probe must be synchronous");
		}
		expect(probeContribution).toEqual({
			panoramic: {
				projection: "fisheye",
				needsStitching: true,
				sourceDevice: "insta360",
				trackCount: 2,
			},
		});

		const insertContribution = insert.handle({
			mediaId: "persisted-insv",
			elementType: "video",
			metadata: {
				name: "VID_001.insv",
				width: 2880,
				height: 2880,
				panoramic: { type: "fisheye" },
			},
		});
		if (insertContribution instanceof Promise) {
			throw new Error("media.insertClip must be synchronous");
		}
		expect(insertContribution).toMatchObject({
			params: {
				"panorama.mode": "erp",
				"panorama.debugView": "erp2",
			},
			canvasSize: { width: 1920, height: 960 },
		});
	});

	it("inserts canonical ERP2 with Public panorama stabilization defaults", () => {
		const insert = panoramaFeature
			.getHandlers()
			.find((candidate) => candidate.point === "media.insertClip");
		if (!insert || insert.point !== "media.insertClip") {
			throw new Error("media.insertClip handler missing");
		}
		const contribution = insert.handle({
			mediaId: "public-insv",
			elementType: "video",
			metadata: {
				name: "VID_002.insv",
				width: 2880,
				height: 2880,
				panoramic: { type: "fisheye" },
				gyro: { hasImu: true, frameReadoutTime: 12.5 },
			},
		});
		if (contribution instanceof Promise) {
			throw new Error("media.insertClip must be synchronous");
		}
		expect(contribution).toMatchObject({
			params: {
				"panorama.debugView": "erp2",
				"gyro.enabled": true,
				"gyro.fusionMethod": "gyro",
				"gyro.smoothingMethod": "frameIir",
			},
		});
	});

	it("persists the detected OSV sync default on insertion", () => {
		const handler = panoramaFeature
			.getHandlers()
			.find((candidate) => candidate.point === "media.insertClip");
		if (!handler || handler.point !== "media.insertClip") {
			throw new Error("media.insertClip handler missing");
		}
		const contribution = handler.handle({
			mediaId: "osv-asset",
			elementType: "video",
			metadata: {
				panoramic: { sourceDevice: "dji" },
				gyro: {
					hasQuaternions: true,
					defaultSyncOffsetMs: 0,
				},
			},
		});
		if (contribution instanceof Promise) {
			throw new Error("media.insertClip must be synchronous");
		}
		expect(contribution.params as Record<string, unknown>).toMatchObject({
			"gyro.enabled": true,
			"gyro.syncOffset": 0,
			"gyro.smoothingMethod": "frameIir",
		});
	});

	it("defers method and readout selection when a panorama is inserted during telemetry extraction", () => {
		const insert = panoramaFeature
			.getHandlers()
			.find((candidate) => candidate.point === "media.insertClip");
		if (!insert || insert.point !== "media.insertClip") {
			throw new Error("media.insertClip handler missing");
		}
		const metadata = {
			panoramic: { type: "fisheye" },
			gyro: { hasImu: false },
		};
		const pending = insert.handle({
			mediaId: "pending-insv",
			elementType: "video",
			metadata: { ...metadata, telemetryStatus: "pending" },
		});
		if (pending instanceof Promise) {
			throw new Error("media.insertClip must be synchronous");
		}
		expect(pending.params).toEqual({
			"panorama.mode": "erp",
			"panorama.debugView": "erp2",
			"gyro.enabled": true,
			"gyro.rollingShutterEnabled": true,
		});
		const noTelemetry = insert.handle({
			mediaId: "panorama-without-imu",
			elementType: "video",
			metadata,
		});
		if (noTelemetry instanceof Promise) {
			throw new Error("media.insertClip must be synchronous");
		}
		expect(noTelemetry.params).toEqual({
			"panorama.mode": "erp",
			"panorama.debugView": "erp2",
		});
	});

	it("uses the active provider's asset-specific fusion and smoothing defaults on insertion", async () => {
		const fallback = PUBLIC_GYRO_METHOD_CATALOG;
		const catalog = {
			...fallback,
			resolveForAsset(asset: Readonly<Record<string, unknown>>) {
				expect(asset.gyro).toMatchObject({ hasImu: true });
				return {
					...fallback,
					fusion: [
						...fallback.fusion,
						{ ...fallback.fusion[0], id: "test-fusion", gravityAssist: true },
					],
					defaults: {
						...fallback.defaults,
						fusion: "test-fusion",
						panoramaSmoothing: "fixed",
					},
				};
			},
		};
		try {
			await panoramaFeature.init?.({
				platform: "web",
				compositor: {} as never,
				capabilities: {
					get: (capability) =>
						capability === "compute.gyro.fusion/v1"
							? { methodCatalog: catalog }
							: undefined,
					getAll: () => [directPanoramaStitchProvider],
					list: () => ["compute.gyro.fusion/v1", "compute.panorama.stitch/v1"],
				},
			} as PluginHostServices);
			const insert = panoramaFeature
				.getHandlers()
				.find((candidate) => candidate.point === "media.insertClip");
			if (!insert || insert.point !== "media.insertClip")
				throw new Error("media.insertClip handler missing");
			expect(
				insert.handle({
					mediaId: "panorama-with-imu",
					elementType: "video",
					metadata: { panoramic: { type: "fisheye" }, gyro: { hasImu: true } },
				}),
			).toMatchObject({
				params: {
					"gyro.enabled": true,
					"gyro.mode": "offline",
					"gyro.fusionMethod": "test-fusion",
					"gyro.smoothingMethod": "fixed",
					"gyro.gravityAssist": true,
				},
			});
		} finally {
			await panoramaFeature.dispose?.();
		}
	});

	it("enables and disables RS matrices from the timeline switch", () => {
		const corrections = Array.from({ length: 128 }, (_, index) => [
			1,
			index / 10_000,
			0,
			0,
		]).flat();
		const mediaAsset = {
			id: "pano-rs-toggle",
			panoramic: { needsStitching: true, sourceDevice: "custom-fisheye" },
			gyro: { hasImu: true, dualLensCalibration: calibration },
		};
		let enabledCalls = 0;
		const enabled = firstPass(
			resolvePanoramaPasses({
				rear: {} as TexImageSource,
				params: {
					"panorama.mode": "little-planet",
					"gyro.enabled": true,
					"gyro.rollingShutterEnabled": true,
					"gyro.frameReadoutTime": 15.36,
				},
				mediaAsset,
				rollingShutterCorrections: corrections,
				onGetRollingShutterCorrection: () => enabledCalls++,
			}),
		);
		let disabledCalls = 0;
		const disabled = firstPass(
			resolvePanoramaPasses({
				rear: {} as TexImageSource,
				params: {
					"panorama.mode": "little-planet",
					"gyro.enabled": true,
					"gyro.rollingShutterEnabled": false,
					"gyro.frameReadoutTime": 15.36,
				},
				mediaAsset,
				rollingShutterCorrections: corrections,
				onGetRollingShutterCorrection: () => disabledCalls++,
			}),
		);

		expect(enabledCalls).toBe(1);
		expect(disabledCalls).toBe(0);
		expect((enabled.packedParams as number[]).slice(14, 16)).toEqual([1, 128]);
		expect((disabled.packedParams as number[]).slice(14, 16)).toEqual([0, 0]);
		expect(readCalibrationData(enabled)).toHaveLength(102 + corrections.length);
		expect(readCalibrationData(disabled)).toHaveLength(102);
	});
});
