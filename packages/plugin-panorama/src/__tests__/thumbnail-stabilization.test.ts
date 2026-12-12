import { describe, expect, it, test } from "bun:test";
import type {
	AssetThumbnailSampleContext,
	AssetThumbnailVideoSource,
} from "@rimecut/api";
import type { DualLensCalibration } from "@rimecut/media-telemetry";
import {
	PANORAMA_DIRECT_SHADER_ID,
	directPanoramaStitchProvider,
	toDirectPanoramaCalibration,
} from "@rimecut/provider-panorama-direct";
import {
	clearStitchProviderEntries,
	setStitchProviderEntries,
} from "../stitch-providers";
import {
	calibrationFor,
	getDecodedSampleTime,
	renderCalibratedThumbnail,
} from "../thumbnail/sampler";
import { panoramaThumbnailSampler } from "../thumbnail";

test("only claims dual-lens panoramic assets", () => {
	for (const sourceDevice of ["insta360", "dji", "gopro"]) {
		expect(
			panoramaThumbnailSampler.claims({
				asset: {
					panoramic: { needsStitching: true, sourceDevice },
				},
			}),
		).toBe(true);
	}
	expect(
		panoramaThumbnailSampler.claims({
			asset: { width: 4096, height: 3072 },
		}),
	).toBe(false);
	expect(
		panoramaThumbnailSampler.claims({
			asset: { panoramic: { projection: "equirectangular" } },
		}),
	).toBe(false);
});

describe("panorama timeline stabilization", () => {
	it("keeps factory stitching when an online result exists", () => {
		const lens = {
			fx: 1000,
			fy: 1000,
			cx: 500,
			cy: 500,
			xi: 0,
			radialDistortion: [0, 0, 0],
			tangentialDistortion: [0, 0],
			calibWidth: 1000,
			calibHeight: 1000,
		};
		const factory: DualLensCalibration = {
			projectionModel: "mei",
			primary: lens,
			secondary: lens,
			secondaryToPrimaryQ: [1, 0, 0, 0],
			targetBasis: [1, 0, 0, 0],
		};
		const online: DualLensCalibration = {
			...factory,
			secondaryToPrimaryQ: [0, 0, 1, 0],
			targetBasis: [0, 1, 0, 0],
		};
		const asset = {
			id: "factory-thumbnail",
			panoramic: { needsStitching: true, sourceDevice: "rimelynx" },
			gyro: { dualLensCalibration: factory },
			onlinePanoramaCalibration: {
				version: 1,
				calibration: online,
				updatedAt: 1,
				sourceTime: 1,
				algorithmId: "test/v1",
			},
		};
		setStitchProviderEntries([
			{ provider: directPanoramaStitchProvider, runtime: null },
		]);
		try {
			const thumbnailCalibration = calibrationFor(asset);
			const factoryCalibration = directPanoramaStitchProvider.createCalibration(
				{
					sourceDevice: "rimelynx",
					dualLens: factory,
				},
			);
			const onlineCalibration = directPanoramaStitchProvider.createCalibration({
				sourceDevice: "rimelynx",
				dualLens: online,
			});
			expect(thumbnailCalibration?.packed).toEqual(factoryCalibration.packed);
			expect(thumbnailCalibration?.packed).not.toEqual(
				onlineCalibration.packed,
			);
		} finally {
			clearStitchProviderEntries();
		}
	});

	it("renders each thumbnail through the calibrated direct compositor pass", async () => {
		let request: { frame: unknown; textures: readonly unknown[] } | undefined;
		const front = { width: 256, height: 256 } as OffscreenCanvas;
		const rear = { width: 256, height: 256 } as OffscreenCanvas;
		const ctx: AssetThumbnailSampleContext = {
			asset: {
				id: "pano-asset",
				panoramic: { sourceDevice: "custom-fisheye" },
			},
			source: { kind: "file", file: new File([], "clip.osv") },
			targetFrameCount: 1,
			frameHeight: 96,
			plan: {
				frameCount: 1,
				frameWidthPx: 192,
				frameAspectRatio: 2,
				sourceDurationSec: 10,
			},
			signal: new AbortController().signal,
			context: {
				getStabilizationCorrection: () => [0.9, 0.1, 0.2, 0.3],
				renderIndependent: async (options) => {
					request = options;
					return front;
				},
			},
		};

		setStitchProviderEntries([
			{ provider: directPanoramaStitchProvider, runtime: null },
		]);
		try {
			expect(
				await renderCalibratedThumbnail({
					ctx,
					front,
					rear,
					timeSecs: 1.25,
					calibration: toDirectPanoramaCalibration({
						model: "equirectangular",
					}),
				}),
			).toBe(front);
		} finally {
			clearStitchProviderEntries();
		}
		const frame = request?.frame as {
			items: Array<{
				preTransformPasses: Array<{
					shader: string;
					packedParams: number[];
				}>;
			}>;
		};
		const pass = frame.items[0]?.preTransformPasses[0];
		expect(pass?.shader).toBe(PANORAMA_DIRECT_SHADER_ID);
		expect(pass?.packedParams.slice(6, 12)).toEqual([1, 0, 0.9, 0.1, 0.2, 0.3]);
	});

	it("uses the decoded keyframe time for its correction", () => {
		expect(getDecodedSampleTime({ timestamp: 4.2 })).toBe(4.2);
		expect(() => getDecodedSampleTime({ timestamp: Number.NaN })).toThrow(
			"PTS",
		);
	});
});

test("prepares stabilization before sampling panorama thumbnails", async () => {
	const events: string[] = [];
	const asset = {
		id: "osv",
		duration: 1,
		panoramic: { needsStitching: true, sourceDevice: "dji" },
		gyro: { hasQuaternions: true },
	};
	const sampler = panoramaThumbnailSampler
		.sample({
			asset,
			source: { kind: "file", file: new File([], "clip.osv") },
			targetFrameCount: 1,
			frameHeight: 96,
			plan: {
				frameCount: 1,
				frameWidthPx: 192,
				frameAspectRatio: 2,
				sourceDurationSec: 1,
			},
			context: {
				prepareStabilization: async () => {
					events.push("prepare");
				},
			},
			signal: new AbortController().signal,
		})
		[Symbol.asyncIterator]();
	await expect(sampler.next()).rejects.toThrow(
		"Input has an unsupported or unrecognizable format",
	);
	expect(events).toEqual(["prepare"]);
});

test("thumbnail stitching ignores unavailable optional correction", async () => {
	setStitchProviderEntries([
		{ provider: directPanoramaStitchProvider, runtime: null },
	]);
	try {
		const result = await renderCalibratedThumbnail({
			ctx: {
				asset: {
					id: "osv",
					panoramic: { needsStitching: true, sourceDevice: "dji" },
				},
				source: { kind: "file", file: new File([], "clip.osv") },
				targetFrameCount: 1,
				frameHeight: 96,
				plan: {
					frameCount: 1,
					frameWidthPx: 192,
					frameAspectRatio: 2,
					sourceDurationSec: 1,
				},
				context: {
					renderIndependent: async () =>
						({ width: 192, height: 96 }) as OffscreenCanvas,
					getStabilizationCorrection: () => {
						throw new Error("correction unavailable");
					},
				},
				signal: new AbortController().signal,
			},
			front: { width: 96, height: 96 } as OffscreenCanvas,
			rear: { width: 96, height: 96 } as OffscreenCanvas,
			timeSecs: 0,
			calibration: toDirectPanoramaCalibration({ model: "equirectangular" }),
		});
		expect(result).toMatchObject({ width: 192, height: 96 });
	} finally {
		clearStitchProviderEntries();
	}
});

test("rear decode rejection closes the fulfilled front frame and source", async () => {
	const originalCanvas = Object.getOwnPropertyDescriptor(
		globalThis,
		"OffscreenCanvas",
	);
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		value: class {
			constructor(
				public width: number,
				public height: number,
			) {}
			getContext() {
				return { imageSmoothingEnabled: false, imageSmoothingQuality: "low" };
			}
		},
		writable: true,
		configurable: true,
	});
	let frontCloses = 0;
	let sourceCloses = 0;
	const source: AssetThumbnailVideoSource = {
		durationSec: 1,
		trackCount: 2,
		async getSample(track) {
			if (track === 1) {
				expect(frontCloses).toBe(1);
				throw new Error("rear decode failed");
			}
			return {
				timestamp: 0.4,
				draw() {},
				close() {
					frontCloses++;
				},
			};
		},
		close() {
			sourceCloses++;
		},
	};
	setStitchProviderEntries([
		{ provider: directPanoramaStitchProvider, runtime: null },
	]);
	try {
		const iterator = panoramaThumbnailSampler
			.sample({
				asset: {
					id: "dual",
					panoramic: { needsStitching: true, sourceDevice: "dji" },
				},
				source: { kind: "file", file: new File([], "clip.osv") },
				targetFrameCount: 1,
				frameHeight: 96,
				plan: {
					frameCount: 1,
					frameWidthPx: 192,
					frameAspectRatio: 2,
					sourceDurationSec: 1,
				},
				context: { openVideoSource: async () => source },
				signal: new AbortController().signal,
			})
			[Symbol.asyncIterator]();
		await expect(iterator.next()).rejects.toThrow("rear decode failed");
		expect(frontCloses).toBe(1);
		expect(sourceCloses).toBe(1);
	} finally {
		if (originalCanvas)
			Object.defineProperty(globalThis, "OffscreenCanvas", originalCanvas);
		else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
		clearStitchProviderEntries();
	}
});

test("stitched iterator uses each lens PTS and releases bitmap plus samples on return", async () => {
	const originalCanvas = Object.getOwnPropertyDescriptor(
		globalThis,
		"OffscreenCanvas",
	);
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		value: class {
			constructor(
				public width: number,
				public height: number,
			) {}
			getContext() {
				return { imageSmoothingEnabled: false, imageSmoothingQuality: "low" };
			}
		},
		writable: true,
		configurable: true,
	});
	const closed: string[] = [];
	let correctionTime: number | undefined;
	let preparedTime: number | undefined;
	let targetBasis: readonly number[] | undefined;
	const image = {
		width: 192,
		height: 96,
		close() {
			closed.push("bitmap");
		},
	} as ImageBitmap;
	const ctx: AssetThumbnailSampleContext = {
		asset: {
			id: "dual",
			panoramic: { needsStitching: true, sourceDevice: "dji" },
		},
		source: { kind: "file", file: new File([], "clip.osv") },
		targetFrameCount: 1,
		frameHeight: 96,
		plan: {
			frameCount: 1,
			frameWidthPx: 192,
			frameAspectRatio: 2,
			sourceDurationSec: 10,
		},
		signal: new AbortController().signal,
		context: {
			openVideoSource: async () => ({
				durationSec: 10,
				trackCount: 2,
				getSample: async (track) => ({
					timestamp: track === 0 ? 1.25 : 1.5,
					draw() {},
					close() {
						closed.push(`lens${track}`);
					},
				}),
				close() {
					closed.push("source");
				},
			}),
			prepareStabilization: async (_id, _asset, time) => {
				if (time !== undefined) preparedTime = time;
			},
			getStabilizationCorrection(options) {
				correctionTime = options.timestampUs;
				targetBasis = options.targetBasis;
				return [1, 0, 0, 0];
			},
			renderIndependent: async () => image,
		},
	};
	setStitchProviderEntries([
		{ provider: directPanoramaStitchProvider, runtime: null },
	]);
	try {
		const iterator = panoramaThumbnailSampler
			.sample(ctx)
			[Symbol.asyncIterator]();
		const result = await iterator.next();
		expect(result.done).toBe(false);
		expect(correctionTime).toBe(1_250_000);
		expect(preparedTime).toBe(correctionTime);
		expect(targetBasis).toEqual([0, 0, 1, 0]);
		expect(closed).toEqual(["lens0", "lens1"]);
		await iterator.return?.();
		expect(closed).toEqual(["lens0", "lens1", "bitmap", "source"]);
	} finally {
		if (originalCanvas)
			Object.defineProperty(globalThis, "OffscreenCanvas", originalCanvas);
		else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
		clearStitchProviderEntries();
	}
});
