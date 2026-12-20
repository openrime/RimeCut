import { afterEach, expect, spyOn, test } from "bun:test";
import * as telemetry from "@rimecut/media-telemetry";
import type { MediaAsset } from "@/lib/media/types";
import * as mediaProbe from "@/lib/media/mediabunny";
import { takeMediaAssetBackgroundTask } from "@/lib/media/background-processing";
import { loadGaugeChannels, peekGaugeChannels } from "@/lib/gauge/data-service";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import * as native from "./native-telemetry";
import {
	attachVideoFrameTimes,
	registerNativeTelemetryTask,
	restoreMediaAssetBackgroundTasks,
} from "./native-telemetry-background";

const restores: Array<() => void> = [];
afterEach(() => {
	for (const restore of restores.splice(0).reverse()) restore();
});

const prepared: native.PreparedTelemetry = {
	telemetry: {
		imu: [
			{ timestamp_us: 0, gyro: [1, 2, 3], accel: [0, 0, 9.81] },
			{ timestamp_us: 1000, gyro: [2, 3, 4], accel: [0, 0, 9.81] },
		],
	},
	counts: {
		imu: 2,
		quaternions: 0,
		stabilizationTargets: 0,
		currentOrientations: 0,
		magnetometer: 0,
		gps: 0,
		exposure: 0,
		frameExposure: 0,
	},
	byteLength: 40,
	token: "new-parser-and-source",
	sourceFingerprint: "new-source",
	cacheHit: false,
	timings: { parseMs: 0, encodeMs: 0, totalMs: 0 },
};

function asset(id: string): MediaAsset {
	return {
		id,
		name: "clip.mp4",
		type: "video",
		size: 1,
		lastModified: 0,
		width: 1920,
		height: 1080,
		source: { kind: "native-path", path: `C:/fixture/${id}.mp4` },
		gyro: { hasImu: true },
		gps: { hasGps: true },
		telemetryStatus: "ready",
	};
}

function storedTelemetry() {
	let stored = { sourceFingerprint: "old-parser-and-source" } as
		| telemetry.TelemetryMeta
		| undefined;
	const load = spyOn(telemetry, "loadTelemetryMeta").mockImplementation(
		async () => stored,
	);
	const remove = spyOn(telemetry, "deleteTelemetry").mockImplementation(
		async () => {
			stored = undefined;
		},
	);
	restores.push(
		() => load.mockRestore(),
		() => remove.mockRestore(),
	);
	return { load, remove };
}

test("indexes video PTS when the format provider declares the gyro clock", async () => {
	const featureId = "test-video-relative-gyro";
	injectionDispatcher.register({
		featureId,
		point: "media.normalizeAsset",
		handle: () => ({ gyro: { imuTimestampsVideoRelative: true } }),
	});
	const probe = spyOn(mediaProbe, "probeVideoFrameTimesUs").mockResolvedValue([
		0, 33_333, 66_867,
	]);
	restores.push(
		() => probe.mockRestore(),
		() => injectionDispatcher.unregisterFeature(featureId),
	);
	const source = { ...asset("native-video-clock"), duration: 0.1 };
	await attachVideoFrameTimes(source);
	await attachVideoFrameTimes(source);
	expect(probe).toHaveBeenCalledWith(source.source, 0.1);
	expect(probe).toHaveBeenCalledTimes(1);
	expect(source.gyro).toEqual({
		hasImu: true,
		videoFrameTimesUs: telemetry.encodeVideoFrameTimes([0, 33_333, 66_867]),
	});
});

test("a fingerprint mismatch deletes old tracks and gauge snapshots before scheduling replacement", async () => {
	const source = asset("native-mismatched");
	const { load, remove } = storedTelemetry();
	const prepare = spyOn(native, "preparePathTelemetry").mockResolvedValue(
		prepared,
	);
	restores.push(() => prepare.mockRestore());
	await loadGaugeChannels({
		assetId: source.id,
		lookupStores: async (store) =>
			store === "gps"
				? [{ timestamp_us: 0, lat: 0, lon: 0, alt: 0, speed: 7 }]
				: null,
	});
	const restored = await restoreMediaAssetBackgroundTasks(source);
	expect(remove).toHaveBeenCalledWith(source.id, undefined);
	expect(await load(source.id)).toBeUndefined();
	expect(peekGaugeChannels({ assetId: source.id })).toBeNull();
	expect(restored.telemetryStatus).toBe("pending");
	expect(restored.gyro).toMatchObject({ hasImu: false, sampleCount: 0 });

	const read = spyOn(native, "readPreparedTelemetry").mockRejectedValue(
		new Error("replacement failed"),
	);
	restores.push(() => read.mockRestore());
	const task = takeMediaAssetBackgroundTask({ asset: restored });
	const patch = await task?.stages[0].run({
		asset: restored,
		targetAssetId: source.id,
		signal: new AbortController().signal,
	});
	expect(patch).toMatchObject({
		gyro: null,
		gps: null,
		telemetryStatus: "failed",
	});
	expect(await load(source.id)).toBeUndefined();
	expect(
		await loadGaugeChannels({
			assetId: source.id,
			lookupStores: async () => null,
		}),
	).toEqual([]);
});

test("restoration failure also removes persisted telemetry instead of leaving stale consumer data", async () => {
	const source = asset("native-restore-failed");
	const { load, remove } = storedTelemetry();
	const prepare = spyOn(native, "preparePathTelemetry").mockRejectedValue(
		new Error("source missing"),
	);
	restores.push(() => prepare.mockRestore());
	const restored = await restoreMediaAssetBackgroundTasks(source);
	expect(restored).toMatchObject({
		gyro: null,
		gps: null,
		telemetryStatus: "failed",
		telemetryError: "source missing",
	});
	expect(remove).toHaveBeenCalledWith(source.id, undefined);
	expect(await load(source.id)).toBeUndefined();
});

test("ready metadata is returned only after the transport commit and cancellation suppresses it", async () => {
	const commit = Promise.withResolvers<void>();
	const storing = Promise.withResolvers<void>();
	const read = spyOn(native, "readPreparedTelemetry").mockResolvedValue(
		new Uint8Array(40),
	);
	const store = spyOn(telemetry, "storeTelemetryTransport").mockImplementation(
		async () => {
			storing.resolve();
			await commit.promise;
		},
	);
	restores.push(
		() => read.mockRestore(),
		() => store.mockRestore(),
	);
	const source = asset("native-commit");
	registerNativeTelemetryTask(source, "C:/fixture/commit.mp4", prepared);
	const signal = new AbortController();
	const task = takeMediaAssetBackgroundTask({ asset: source })!;
	let finished = false;
	const running = task.stages[0]
		.run({ asset: source, targetAssetId: source.id, signal: signal.signal })
		.then((patch) => {
			finished = true;
			return patch;
		});
	await storing.promise;
	expect(finished).toBe(false);
	commit.resolve();
	expect(await running).toMatchObject({
		telemetryStatus: "ready",
		gyro: { hasImu: true, sampleCount: 2 },
	});

	registerNativeTelemetryTask(source, "C:/fixture/commit.mp4", prepared);
	const cancelled = takeMediaAssetBackgroundTask({ asset: source })!;
	signal.abort();
	expect(
		await cancelled.stages[0].run({
			asset: source,
			targetAssetId: source.id,
			signal: signal.signal,
		}),
	).toBeNull();
});

test("switching projects while restoration prepares cannot invalidate another session's tracks", async () => {
	const source = asset("native-restore-cancelled");
	const { load, remove } = storedTelemetry();
	const preparation = Promise.withResolvers<native.PreparedTelemetry>();
	const prepare = spyOn(native, "preparePathTelemetry").mockReturnValue(
		preparation.promise,
	);
	restores.push(() => prepare.mockRestore());
	const controller = new AbortController();
	const restored = restoreMediaAssetBackgroundTasks(source, controller.signal);
	controller.abort(new Error("project changed"));
	preparation.resolve(prepared);
	await expect(restored).rejects.toThrow("project changed");
	expect(remove).not.toHaveBeenCalled();
	expect((await load(source.id))?.sourceFingerprint).toBe(
		"old-parser-and-source",
	);
});

test("restoring unknown dimensions never derives a zero-sized gyro calibration", async () => {
	const source = {
		...asset("unknown-dimensions"),
		width: undefined,
		height: undefined,
	};
	const prepare = spyOn(native, "preparePathTelemetry").mockResolvedValue(
		prepared,
	);
	const { load } = storedTelemetry();
	const gyro = spyOn(telemetry, "getGyroMetadata");
	restores.push(
		() => prepare.mockRestore(),
		() => gyro.mockRestore(),
	);
	const restored = await restoreMediaAssetBackgroundTasks(source);
	expect(restored.gyro).toBeNull();
	expect(gyro).not.toHaveBeenCalled();
	expect(load).toHaveBeenCalled();
});

test("ready metadata preserves compact frame timing and legacy restoration needs no new probe", async () => {
	const times = [-100, 0, 33_333, 66_867];
	const source = asset("legacy-pts");
	source.gyro = { videoFrameTimesUs: times };
	const probe = spyOn(mediaProbe, "probeVideoFrameTimesUs");
	restores.push(() => probe.mockRestore());
	await attachVideoFrameTimes(source);
	expect(probe).not.toHaveBeenCalled();
	const compact = (
		source.gyro as { videoFrameTimesUs: telemetry.VideoFrameTimes }
	).videoFrameTimesUs;
	expect(Array.isArray(compact)).toBe(false);
	const { preparedTelemetryMetadata } = await import(
		"./native-telemetry-background"
	);
	for (const ready of [false, true]) {
		const metadata = await preparedTelemetryMetadata(prepared, source, ready);
		const gyro = metadata.gyro as {
			videoFrameTimesUs: telemetry.VideoFrameTimes;
		};
		expect(
			Array.from(telemetry.decodeVideoFrameTimes(gyro.videoFrameTimesUs)),
		).toEqual(times);
	}
});

test("fresh imports adopt recognized timestamp anchors without changing restored assets", async () => {
	const legacy = asset("legacy-osv");
	legacy.name = "clip.OSV";
	legacy.gyro = { hasQuaternions: true };
	const { preparedTelemetryMetadata } = await import(
		"./native-telemetry-background"
	);
	const fresh = await preparedTelemetryMetadata(
		prepared,
		{ ...legacy, gyro: undefined },
		false,
	);
	expect(fresh.gyro).toHaveProperty("frameTimestampAnchor", "readout-start");

	const restore = spyOn(native, "preparePathTelemetry").mockResolvedValue(
		prepared,
	);
	storedTelemetry();
	restores.push(() => restore.mockRestore());
	const restored = await restoreMediaAssetBackgroundTasks(legacy);
	expect(restored.gyro).toBeDefined();
	expect(restored.gyro).not.toHaveProperty("frameTimestampAnchor");
	const ready = await preparedTelemetryMetadata(prepared, legacy, true);
	expect(ready.gyro).not.toHaveProperty("frameTimestampAnchor");
});

test("reuses one-shot admission telemetry preparation once without skipping subsequent revalidation", async () => {
	const item = asset("one-shot-rimv");
	storedTelemetry();
	const prepare = spyOn(native, "preparePathTelemetry").mockResolvedValue(
		prepared,
	);
	restores.push(() => prepare.mockRestore());

	native.stashPreparedSourceTelemetry(
		item.source,
		"C:/fixture/one-shot-rimv.mp4",
		prepared,
	);
	const firstRestore = await restoreMediaAssetBackgroundTasks(item);
	expect(firstRestore.telemetryFingerprint).toBe(prepared.token);
	expect(prepare).not.toHaveBeenCalled();

	// Subsequent restoration on the same source object must re-verify disk identity
	const secondRestore = await restoreMediaAssetBackgroundTasks(item);
	expect(secondRestore.telemetryFingerprint).toBe(prepared.token);
	expect(prepare).toHaveBeenCalledTimes(1);
});
