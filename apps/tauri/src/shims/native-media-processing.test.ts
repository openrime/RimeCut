import { beforeAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { MediaSource } from "@rimecut/api";
import {
	getGpsMetadata,
	getGyroMetadata,
	getGyroSyncDefaults,
	initializeNativeMediaPolicy,
} from "@rimecut/media-telemetry";
import { toast } from "sonner";
import type { probeVideoFile } from "@/lib/media/mediabunny";
import type { MediaAsset } from "@/lib/media/types";
import type { FileInfo } from "@tauri-apps/plugin-fs";
import { featureRegistry } from "@/lib/plugins/registry";
import {
	hasMediaAssetBackgroundTask,
	discardMediaAssetBackgroundTask,
} from "@/lib/media/background-processing";
import { retainedProbeRegistry } from "./native-probe-registry";

const tauriInvoke = mock(
	async (_command: string, _payload: unknown) => undefined as unknown,
);
mock.module("@tauri-apps/api/core", () => ({
	convertFileSrc: (path: string) => `asset://${path}`,
	invoke: tauriInvoke,
}));
mock.module("../tauri/commands", () => ({
	invokeCommand: (command: string, payload: unknown) =>
		tauriInvoke(command, payload),
}));
import {
	extractPathTelemetry,
	probePluginMetadata,
	generateImageThumbnail,
	processMediaAssets,
	restoreMediaAssetBackgroundTasks,
} from "./native-media-processing";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import {
	detectPanoramic,
	getMediaSourceFileName,
} from "@rimecut/plugin-panorama/runtime";

beforeAll(async () => {
	await initializeNativeMediaPolicy();
});
beforeEach(() => tauriInvoke.mockReset());

function serveTelemetry(telemetry: Record<string, unknown>) {
	const metadata = { ...telemetry };
	for (const key of [
		"imu",
		"quaternions",
		"stabilizationTargets",
		"currentOrientations",
		"magnetometer",
		"gps",
		"exposure",
		"frameExposure",
	]) {
		if (Array.isArray(metadata[key])) metadata[key] = [];
	}
	const fields = new TextEncoder().encode(JSON.stringify(metadata));
	const bytes = new Uint8Array(40 + fields.length);
	bytes.set(new TextEncoder().encode("RMT1"));
	const view = new DataView(bytes.buffer);
	view.setUint32(4, 1, true);
	view.setBigUint64(8, BigInt(bytes.length), true);
	view.setUint32(16, fields.length, true);
	bytes.set(fields, 40);
	const counts = Object.fromEntries(
		[
			"imu",
			"quaternions",
			"stabilizationTargets",
			"currentOrientations",
			"magnetometer",
			"gps",
			"exposure",
			"frameExposure",
		].map((key) => [
			key,
			Array.isArray(telemetry[key]) ? telemetry[key].length : 0,
		]),
	);
	tauriInvoke.mockImplementation(async (_command, payload) => {
		if ((payload as { mode?: string })?.mode === "prepare")
			return new TextEncoder().encode(
				JSON.stringify({
					telemetry,
					counts,
					byteLength: bytes.length,
					token: "test-token",
					sourceFingerprint: "test-source",
					cacheHit: false,
					timings: { parseMs: 0, encodeMs: 0, totalMs: 0 },
				}),
			).buffer;
		return bytes.buffer;
	});
}

test("routes path-backed DJI telemetry through the public parser", async () => {
	const parsed = JSON.stringify({
		cameraBrand: "DJI",
		cameraModel: "OsmoAction4",
		imu: [],
		quaternions: [
			{ timestamp_us: 0, w: 1, x: 0, y: 0, z: 0 },
			{ timestamp_us: 1_000, w: 0.99, x: 0.01, y: 0, z: 0 },
		],
	});
	serveTelemetry(JSON.parse(parsed));

	const telemetry = await extractPathTelemetry("C:/media/action4.mp4");

	expect(tauriInvoke).toHaveBeenCalledWith("media_extract_telemetry", {
		path: "C:/media/action4.mp4",
		mode: "prepare",
	});
	expect(telemetry).toMatchObject({
		cameraBrand: "DJI",
		cameraModel: "OsmoAction4",
		quaternions: expect.any(Array),
	});
});

test("routes claimed telemetry through the injected provider", async () => {
	injectionDispatcher.register({
		featureId: "test-telemetry-provider",
		point: "media.telemetryExtract",
		handle: ({ path }) => {
			if (path?.endsWith(".claimed")) {
				return {
					claimed: true,
					telemetry: {
						cameraBrand: "CustomBrand",
						imu: [{ timestamp_us: 1_000, gyro: [1, 2, 3], accel: [4, 5, 6] }],
					},
				};
			}
			return { claimed: false };
		},
	});

	const telemetry = await extractPathTelemetry("C:/media/clip.claimed");
	expect(telemetry.cameraBrand).toBe("CustomBrand");
	expect(tauriInvoke).not.toHaveBeenCalled();
	injectionDispatcher.unregisterFeature("test-telemetry-provider");
});

test("propagates claimed provider failure without falling back to host baseline", async () => {
	injectionDispatcher.register({
		featureId: "test-failing-provider",
		point: "media.telemetryExtract",
		handle: () => ({
			claimed: true,
			error: "Private container parser error: corrupted header",
		}),
	});

	await expect(
		extractPathTelemetry("C:/media/corrupt.claimed"),
	).rejects.toThrow("Private container parser error: corrupted header");
	expect(tauriInvoke).not.toHaveBeenCalled();
	injectionDispatcher.unregisterFeature("test-failing-provider");
});

test("lets a format request the same host entry with its required extension", async () => {
	injectionDispatcher.register({
		featureId: "test-host-extension",
		point: "media.telemetryExtract",
		handle: async ({ extractWithHost }) => ({
			claimed: true,
			telemetry: await extractWithHost?.("rimv"),
		}),
	});
	try {
		serveTelemetry({ cameraBrand: "Extension", imu: [] });
		const telemetry = await extractPathTelemetry("C:/media/clip.rimv");
		expect(tauriInvoke).toHaveBeenCalledWith("media_extract_telemetry", {
			path: "C:/media/clip.rimv",
			mode: "prepare",
			requiredBrand: "rimv",
		});
		expect(telemetry.cameraBrand).toBe("Extension");
	} finally {
		injectionDispatcher.unregisterFeature("test-host-extension");
	}
});

test("routes unclaimed telemetry to public baseline parser", async () => {
	serveTelemetry({ cameraBrand: "Baseline", imu: [] });
	const telemetry = await extractPathTelemetry("C:/media/unclaimed.mp4");
	expect(tauriInvoke).toHaveBeenCalledWith("media_extract_telemetry", {
		path: "C:/media/unclaimed.mp4",
		mode: "prepare",
	});
	expect(telemetry.cameraBrand).toBe("Baseline");
});
test("reads WebCodecs video dimensions before deriving gyro metadata", async () => {
	const { mediaFormatRegistry } = await import("@/lib/plugins/format-registry");
	mediaFormatRegistry.build();
	const source: MediaSource = {
		kind: "app-container-path",
		path: "C:/media/hero8.mp4",
	};
	const { featureRegistry } = await import("@/lib/plugins/registry");
	const routerSpy = spyOn(
		featureRegistry,
		"getCodecBackendRouter",
	).mockReturnValue({
		getSnapshot: () => ({ decode: { selected: "web" } }),
	} as ReturnType<typeof featureRegistry.getCodecBackendRouter>);
	const statSpy = spyOn(
		await import("@tauri-apps/plugin-fs"),
		"stat",
	).mockResolvedValue({
		size: 100,
		mtime: new Date(0),
	} as FileInfo);
	const events: string[] = [];
	injectionDispatcher.register({
		featureId: "test-webcodecs-admission",
		point: "media.sourceAdmission",
		handle: () => ({ claimed: true, admitted: true }),
	});
	const probeSpy = spyOn(
		await import("@/lib/media/mediabunny"),
		"probeVideoFile",
	).mockImplementation(async () => {
		events.push("probe-video");
		return {
			duration: 2,
			width: 1920,
			height: 1080,
			fps: 30,
			hasAudio: false,
			thumbnailUrl: "data:image/png;base64,test",
			rotation: 0,
		} as Awaited<ReturnType<typeof probeVideoFile>>;
	});
	const gyroSpy = spyOn(
		await import("@rimecut/media-telemetry"),
		"getGyroMetadata",
	).mockImplementation((request) => {
		events.push(`gyro:${request.width}x${request.height}`);
		return undefined;
	});
	const telemetry = JSON.stringify({
		cameraBrand: "GoPro",
		cameraModel: "HERO8 Black",
		imu: [{ timestamp_us: 0, gyro: [0, 0, 0], accel: [0, 0, 0] }],
	});
	serveTelemetry(JSON.parse(telemetry));
	try {
		const [asset] = await processMediaAssets({ sources: [source] });
		expect(probeSpy).toHaveBeenCalledTimes(1);
		expect(gyroSpy).toHaveBeenCalledWith(
			expect.objectContaining({ width: 1920, height: 1080 }),
		);
		expect(events.indexOf("probe-video")).toBeLessThan(
			events.indexOf("gyro:1920x1080"),
		);
		expect(asset).toMatchObject({ width: 1920, height: 1080 });
	} finally {
		injectionDispatcher.unregisterFeature("test-webcodecs-admission");
		probeSpy.mockRestore();
		gyroSpy.mockRestore();
		routerSpy.mockRestore();
		statSpy.mockRestore();
	}
});

test("uses format-specific native gyro sync defaults", () => {
	expect(getGyroSyncDefaults("DJI_001.OSV")).toEqual({
		defaultSyncOffsetMs: 0,
		syncVideoTrack: 1,
	});
	for (const name of ["clip.insv", "clip.mp4"]) {
		expect(getGyroSyncDefaults(name)).toEqual({
			defaultSyncOffsetMs: 0,
			syncVideoTrack: 0,
		});
	}
});

test("caps a web-first import to the duration of its native video pair", async () => {
	const router = featureRegistry.getCodecBackendRouter();
	const snapshot = router.getSnapshot();
	const selection = spyOn(router, "getSnapshot").mockReturnValue({
		...snapshot,
		decode: { ...snapshot.decode, selected: "web" },
	});
	const probe = spyOn(
		await import("@/lib/media/mediabunny"),
		"probeVideoFile",
	).mockResolvedValue({
		duration: 57,
		width: 2880,
		height: 2880,
		fps: 30,
		hasAudio: false,
		rotation: 0,
		thumbnailUrl: "data:image/png;base64,test",
	} as Awaited<ReturnType<typeof probeVideoFile>>);
	const featureId = "test-paired-web-import";
	injectionDispatcher.register({
		featureId,
		point: "media.probe",
		handle: () => ({ videoTrackCount: 2, codecPreference: "native" }),
	});
	tauriInvoke.mockImplementation(async (command, payload) => {
		if (command === "native_plugin_status") return { loaded: true };
		if ((payload as { command?: string }).command === "media_open") {
			return {
				width: 2880,
				height: 2880,
				durationSecs: 56,
				frameRate: 30,
				videoTrackCount: 2,
			};
		}
	});
	try {
		const [asset] = await processMediaAssets({
			sources: [
				{
					kind: "content-uri",
					uri: "content://media/videos/uneven-tracks",
					displayName: "uneven-tracks.mp4",
					capabilityId: "video-uneven-tracks",
					grantDisposition: "persisted",
				},
			],
		});
		expect(probe).toHaveBeenCalledTimes(1);
		expect(asset?.duration).toBe(56);
	} finally {
		await retainedProbeRegistry.clear();
		injectionDispatcher.unregisterFeature(featureId);
		probe.mockRestore();
		selection.mockRestore();
	}
});

test("builds stabilizer metadata for path-backed INSV telemetry", () => {
	const gyro = getGyroMetadata({
		telemetry: {
			cameraModel: "Insta360 X4",
			imu: [
				{ timestamp_us: 0, gyro: [1, 2, 3], accel: [4, 5, 6] },
				{ timestamp_us: 5_000, gyro: [2, 3, 4], accel: [5, 6, 7] },
			],
			frameReadoutTime: -10_012.5,
		},
		name: "VID_20251108_092516_00_004.insv",
		mediaId: "asset-1",
		width: 2880,
		height: 2880,
	});

	expect(gyro).toMatchObject({
		hasImu: true,
		hasQuaternions: false,
		imuDataRef: "asset-1",
		cameraModel: "Insta360 X4",
		videoWidth: 2880,
		videoHeight: 2880,
		defaultSyncOffsetMs: 0,
		syncVideoTrack: 0,
		frameReadoutTime: 12.5,
		frameReadoutDirection: "right-to-left",
	});
});

test.each([
	"windows",
	"macos",
	"ios",
] as const)("reopens a legacy rotated %s video with display dimensions and a fresh poster", async (targetPlatform) => {
	const platform = spyOn(
		await import("@/lib/plugins/platform"),
		"getCurrentPlatform",
	).mockReturnValue(targetPlatform);
	const probe = spyOn(
		await import("@/lib/media/mediabunny"),
		"probeVideoDisplayGeometry",
	).mockResolvedValue({ width: 1080, height: 1920, rotation: 90 });
	try {
		const asset = {
			id: "legacy-video",
			name: "legacy.mp4",
			type: "video",
			source: { kind: "file", file: new File([], "legacy.mp4") },
			size: 0,
			lastModified: 0,
			width: 1920,
			height: 1080,
			thumbnailUrl: "data:image/png;base64,legacy",
		} satisfies MediaAsset;
		expect(await restoreMediaAssetBackgroundTasks(asset)).toMatchObject({
			width: 1080,
			height: 1920,
			dimensionSpace: "display",
			rotation: 90,
			thumbnailUrl: undefined,
		});
	} finally {
		probe.mockRestore();
		platform.mockRestore();
	}
});

test.each([
	[true, true],
	[true, false],
	[false, true],
	[false, false],
])("preserves orientation track availability (%s, %s) in native metadata", (current, target) => {
	const sample = { timestamp_us: 0, w: 1, x: 0, y: 0, z: 0 };
	const gyro = getGyroMetadata({
		telemetry: {
			imu: [{ timestamp_us: 0, gyro: [0, 0, 0], accel: [0, 0, 9.81] }],
			currentOrientations: current ? [sample] : [],
			stabilizationTargets: target ? [sample] : [],
		},
		name: "clip.mp4",
		mediaId: "asset-orientation",
		width: 1920,
		height: 1080,
	});
	expect(gyro).toMatchObject({
		hasImu: true,
		hasCurrentOrientations: current,
		hasStabilizationTargets: target,
	});
});

test("retains orientation-only telemetry without IMU or ordinary quaternions", () => {
	const sample = { timestamp_us: 0, w: 1, x: 0, y: 0, z: 0 };
	const gyro = getGyroMetadata({
		telemetry: {
			currentOrientations: [sample],
			stabilizationTargets: [sample],
		},
		name: "clip.mp4",
		mediaId: "orientation-only",
		width: 1920,
		height: 1080,
	});
	expect(gyro).toMatchObject({
		hasImu: false,
		hasQuaternions: false,
		hasCurrentOrientations: true,
		hasStabilizationTargets: true,
		sampleCount: 1,
	});
});

test("preserves panorama calibration when native telemetry has no motion samples", () => {
	const calibration = {
		projectionModel: "equidistant" as const,
		primary: {
			fx: 1000,
			fy: 1000,
			cx: 500,
			cy: 500,
			calibWidth: 1000,
			calibHeight: 1000,
		},
		secondary: {
			fx: 1000,
			fy: 1000,
			cx: 500,
			cy: 500,
			calibWidth: 1000,
			calibHeight: 1000,
		},
		secondaryToPrimaryQ: [1, 0, 0, 0] as [number, number, number, number],
	};
	const gyro = getGyroMetadata({
		telemetry: {
			cameraModel: "GenericDualLens",
			dualLensCalibration: calibration,
		},
		name: "clip.mp4",
		mediaId: "asset-duallens",
		width: 2000,
		height: 1000,
	});

	expect(gyro).toMatchObject({
		hasImu: false,
		hasQuaternions: false,
		...getGyroSyncDefaults("clip.mp4"),
		sampleRate: 0,
		sampleCount: 0,
		imuDataRef: "asset-duallens",
		cameraModel: "GenericDualLens",
		videoWidth: 2000,
		videoHeight: 1000,
		dualLensCalibration: calibration,
	});
});

test("builds map metadata for path-backed telemetry", () => {
	const gps = getGpsMetadata({
		telemetry: {
			cameraModel: "GPS camera",
			gps: [
				{ timestamp_us: 100_000, lat: 31, lon: 121, alt: 3 },
				{ timestamp_us: 1_100_000, lat: 32, lon: 123, alt: 4 },
			],
		},
		mediaId: "asset-gps",
	});

	expect(gps).toEqual({
		hasGps: true,
		hasQuaternions: false,
		sampleCount: 2,
		sampleRate: 1,
		bbox: { minLat: 31, maxLat: 32, minLon: 121, maxLon: 123 },
		durationSec: 1,
		cameraModel: "GPS camera",
		gpsDataRef: "asset-gps",
	});
});

test("runs extension-based panorama probes even when dimensions are unavailable", async () => {
	injectionDispatcher.register({
		featureId: "panorama-probe-test",
		point: "media.probe",
		handle: (context) => {
			const panoramic = detectPanoramic(
				context.width,
				context.height,
				getMediaSourceFileName(context.source),
			);
			return panoramic ? { panoramic } : {};
		},
	});
	try {
		const metadata = await probePluginMetadata({
			id: "asset-osv",
			source: { kind: "app-container-path", path: "C:/media/clip.OSV" },
			width: 0,
			height: 0,
			duration: 0,
		});
		expect(metadata.panoramic).toEqual({
			projection: "fisheye",
			needsStitching: true,
			sourceDevice: "dji",
			trackCount: 2,
		});
	} finally {
		injectionDispatcher.unregisterFeature("panorama-probe-test");
	}
});

test("imports image Blobs and continues a batch after read and decode failures", async () => {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
	const originalDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	const blobs = new Map<string, Blob>();
	const imageUrls: string[] = [];
	const createUrl = URL.createObjectURL.bind(URL);
	const revokeUrl = URL.revokeObjectURL.bind(URL);
	const createSpy = spyOn(URL, "createObjectURL").mockImplementation((blob) => {
		const url = createUrl(blob);
		blobs.set(url, blob);
		return url;
	});
	const revokeSpy = spyOn(URL, "revokeObjectURL");
	const toastSpy = spyOn(toast, "error").mockImplementation(() => "error");
	const consoleSpy = spyOn(console, "error").mockImplementation(() => {});
	const drawImage = mock(() => {});
	class BatchImage extends EventTarget {
		naturalWidth = 1920;
		naturalHeight = 1080;
		remove() {}
		set src(url: string) {
			imageUrls.push(url);
			const blob = blobs.get(url);
			if (!blob) throw new Error("Image must decode this import's Blob URL");
			void blob.text().then((bytes) => {
				this.dispatchEvent(new Event(bytes === "bad" ? "error" : "load"));
			});
		}
	}
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: { Image: BatchImage },
	});
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: {
			createElement: () => ({
				getContext: () => ({ drawImage }),
				toDataURL: () => "data:image/jpeg;base64,thumbnail",
			}),
		},
	});
	tauriInvoke.mockImplementation(async (command, payload) => {
		const { uri } = payload as { uri: string };
		if (uri.endsWith("unreadable")) throw new Error("content read failed");
		if (command === "android_media_source_size") return 4;
		if (command === "android_read_media_range") {
			return new TextEncoder().encode(uri.endsWith("corrupt") ? "bad" : "good")
				.buffer;
		}
		throw new Error(`Unexpected image command: ${command}`);
	});
	try {
		const file = new File(["good"], "file.png", { type: "image/png" });
		expect(await generateImageThumbnail({ imageFile: file })).toEqual({
			thumbnailUrl: "data:image/jpeg;base64,thumbnail",
			width: 1920,
			height: 1080,
		});
		expect(tauriInvoke).not.toHaveBeenCalled();
		expect(toastSpy).not.toHaveBeenCalled();
		const content = (id: string): MediaSource => ({
			kind: "content-uri",
			uri: `content://media/images/${id}`,
			displayName: `${id}.jpg`,
			capabilityId: `image-${id}`,
			grantDisposition: "persisted",
		});
		const sources: MediaSource[] = [
			{
				kind: "file",
				file: new File(["bad"], "bad.png", { type: "image/png" }),
			},
			content("unreadable"),
			content("corrupt"),
			content("valid"),
			{ kind: "file", file },
		];
		const assets = await processMediaAssets({ sources });
		expect(assets.map(({ name }) => name)).toEqual(["valid.jpg", "file.png"]);
		for (const asset of assets) {
			expect(asset).toMatchObject({
				type: "image",
				width: 1920,
				height: 1080,
				thumbnailUrl: "data:image/jpeg;base64,thumbnail",
			});
		}
		expect(toastSpy).toHaveBeenCalledTimes(3);
		expect(drawImage).toHaveBeenCalledTimes(3);
		expect(imageUrls).toHaveLength(5);
		for (const url of imageUrls) {
			expect(url.startsWith("blob:")).toBe(true);
			expect(
				revokeSpy.mock.calls.filter(([released]) => released === url),
			).toHaveLength(1);
		}
		expect(assets[1].url).not.toBe(imageUrls[4]);
		expect(revokeSpy).not.toHaveBeenCalledWith(assets[1].url);
	} finally {
		for (const url of blobs.keys()) revokeUrl(url);
		createSpy.mockRestore();
		revokeSpy.mockRestore();
		toastSpy.mockRestore();
		consoleSpy.mockRestore();
		tauriInvoke.mockReset();
		tauriInvoke.mockImplementation(async () => undefined);
		if (originalWindow)
			Object.defineProperty(globalThis, "window", originalWindow);
		else Reflect.deleteProperty(globalThis, "window");
		if (originalDocument) {
			Object.defineProperty(globalThis, "document", originalDocument);
		} else Reflect.deleteProperty(globalThis, "document");
	}
});

test.each([
	["windows", 0, undefined],
	["windows", 90, undefined],
	["windows", 180, undefined],
	["windows", 270, undefined],
	["macos", 90, 90],
	["macos", 270, undefined],
	["ios", 90, 90],
	["android", undefined, undefined],
	["linux", undefined, undefined],
	["web", undefined, undefined],
] as const)("%s native video imports preserve dimensions with rotation %s (native=%s) without waiting for a thumbnail", async (platform, rotation, nativeRotation) => {
	const platformSpy = spyOn(
		await import("@/lib/plugins/platform"),
		"getCurrentPlatform",
	).mockReturnValue(platform);
	const rotationProbe = spyOn(
		await import("@/lib/media/mediabunny"),
		"probeVideoRotation",
	).mockResolvedValue(rotation ?? 90);
	const router = featureRegistry.getCodecBackendRouter();
	const snapshot = router.getSnapshot();
	const selection = spyOn(router, "getSnapshot").mockReturnValue({
		...snapshot,
		decode: { ...snapshot.decode, selected: "native" },
	});
	const pendingThumbnail = Promise.withResolvers<never>();
	const commands: string[] = [];
	let openedId: string | undefined;
	tauriInvoke.mockImplementation(async (command, input) => {
		if (command === "media_extract_telemetry") {
			return JSON.stringify({ cameraModel: "test", imu: [], quaternions: [] });
		}
		if (command !== "native_plugin_invoke")
			throw new Error(`Unexpected command: ${command}`);
		const invocation = input as {
			command: string;
			payload: { mediaId: string };
		};
		commands.push(invocation.command);
		if (invocation.command === "media_open") {
			openedId = invocation.payload.mediaId;
			return {
				width: 1920,
				height: 1080,
				durationSecs: 12,
				frameRate: 30,
				videoTrackCount: 1,
				...(nativeRotation !== undefined ? { rotation: nativeRotation } : {}),
			};
		}
		if (invocation.command === "media_thumbnail")
			return pendingThumbnail.promise;
		if (invocation.command === "media_close") return;
		throw new Error(`Unexpected native command: ${invocation.command}`);
	});
	const source: MediaSource = {
		kind: "content-uri",
		uri: "content://media/videos/preview-first",
		displayName: "preview-first.mp4",
		capabilityId: "video-preview-first",
		grantDisposition: "persisted",
	};
	try {
		const assets = await processMediaAssets({ sources: [source] });
		expect(assets).toHaveLength(1);
		const asset = assets[0];
		expect(asset).toMatchObject({
			width: 1920,
			height: 1080,
			duration: 12,
			fps: 30,
		});
		expect(asset.rotation).toBe(rotation);
		const usesCodedDimensions =
			platform === "windows" || platform === "macos" || platform === "ios";
		expect(asset.dimensionSpace).toBe(
			usesCodedDimensions ? "coded" : undefined,
		);
		if (usesCodedDimensions && nativeRotation === undefined)
			expect(rotationProbe).toHaveBeenCalledWith({ source });
		else expect(rotationProbe).not.toHaveBeenCalled();
		expect(asset.thumbnailUrl).toBeUndefined();
		expect(hasMediaAssetBackgroundTask({ asset })).toBe(true);
		expect(commands).toEqual(["media_open"]);
		const probe = retainedProbeRegistry.claim(source.uri);
		expect(probe?.probeId).toBe(openedId);
		if (!probe) throw new Error("Native import did not retain its probe");
		await probe.release();
		expect(commands).toEqual(["media_open", "media_close"]);
		discardMediaAssetBackgroundTask({ asset });
	} finally {
		await retainedProbeRegistry.clear();
		rotationProbe.mockRestore();
		platformSpy.mockRestore();
		selection.mockRestore();
		tauriInvoke.mockReset();
		tauriInvoke.mockImplementation(async () => undefined);
	}
});
