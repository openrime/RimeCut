import {
	deleteTelemetry,
	encodeVideoFrameTimes,
	findLensPreset,
	getGpsMetadata,
	getGyroMetadata,
	hasInsvExposureClock,
	initializeNativeMediaPolicy,
	initializeVideoFrameTimes,
	loadTelemetryMeta,
	storeTelemetryTransport,
} from "@rimecut/media-telemetry";
import type { MediaAsset } from "@/lib/media/types";
import type { GyroMetadata } from "@rimecut/gyro-engine-wasm";
import { probeVideoFrameTimesUs } from "@/lib/media/mediabunny";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { registerMediaAssetBackgroundTask } from "@/lib/media/background-processing";
import { invalidateGaugeChannels } from "@/lib/gauge/data-service";
import {
	preparePathTelemetry,
	readPreparedTelemetry,
	takePreparedSourceTelemetry,
	telemetrySourcePath,
	type PreparedTelemetry,
} from "./native-telemetry";

export async function preparedTelemetryMetadata(
	prepared: PreparedTelemetry,
	asset: {
		id: string;
		name: string;
		width?: number;
		height?: number;
		gyro?: unknown;
	},
	ready: boolean,
): Promise<Record<string, unknown>> {
	await Promise.all([
		initializeNativeMediaPolicy(),
		initializeVideoFrameTimes(),
	]);
	const telemetry = prepared.telemetry;
	const width = asset.width ?? 0;
	const height = asset.height ?? 0;
	const preset = findLensPreset(telemetry.cameraModel, width, height);
	const gyro =
		width > 0 && height > 0
			? getGyroMetadata({
					telemetry,
					name: asset.name,
					mediaId: asset.id,
					width,
					height,
					fallbackFrameReadoutTime: preset?.frameReadoutTime,
				})
			: undefined;
	const gps = getGpsMetadata({ telemetry, mediaId: asset.id });
	if (gyro) {
		const existing = asset.gyro as GyroMetadata | undefined;
		if (existing) {
			if (existing.frameTimestampAnchor === undefined)
				delete gyro.frameTimestampAnchor;
			else gyro.frameTimestampAnchor = existing.frameTimestampAnchor;
		}
		if (existing?.videoFrameTimesUs) {
			const times = existing.videoFrameTimesUs;
			Object.assign(gyro, {
				videoFrameTimesUs: Array.isArray(times)
					? encodeVideoFrameTimes(times)
					: times,
			});
		}
		const key =
			prepared.counts.imu > 0
				? "imu"
				: prepared.counts.quaternions > 0
					? "quaternions"
					: "currentOrientations";
		const count = prepared.counts[key];
		const samples = telemetry[key] ?? [];
		const span =
			samples.length > 1
				? samples[samples.length - 1].timestamp_us - samples[0].timestamp_us
				: 0;
		gyro.sampleCount = ready ? count : 0;
		gyro.sampleRate = ready && span > 0 ? (count * 1e6) / span : 0;
		gyro.hasImu = ready && prepared.counts.imu > 0;
		gyro.hasQuaternions = ready && prepared.counts.quaternions > 0;
		gyro.hasCurrentOrientations =
			ready && prepared.counts.currentOrientations > 0;
		gyro.hasStabilizationTargets =
			ready && prepared.counts.stabilizationTargets > 0;
	}
	if (gps) {
		const points = telemetry.gps ?? [];
		const span =
			points.length > 1
				? points[points.length - 1].timestamp_us - points[0].timestamp_us
				: 0;
		gps.sampleCount = prepared.counts.gps;
		gps.sampleRate =
			telemetry.gpsSamplingRateHz ??
			(span > 0 ? (prepared.counts.gps * 1e6) / span : 0);
		if (prepared.gpsBounds) gps.bbox = prepared.gpsBounds;
	}
	return {
		telemetryStatus: ready ? "ready" : "pending",
		telemetryError: null,
		telemetryFingerprint: prepared.token,
		gyro: gyro ?? null,
		gps: ready
			? (gps ?? null)
			: gps
				? { ...gps, hasGps: false, hasQuaternions: false, sampleCount: 0 }
				: null,
	};
}

export async function attachVideoFrameTimes(
	asset: MediaAsset,
	freshImport = true,
): Promise<void> {
	const gyro = asset.gyro as GyroMetadata | null | undefined;
	if (!gyro) return;
	await initializeVideoFrameTimes();
	if (gyro.videoFrameTimesUs) {
		// Compact old persisted arrays before another portable/IPC serialization.
		if (Array.isArray(gyro.videoFrameTimesUs)) {
			asset.gyro = {
				...gyro,
				videoFrameTimesUs: encodeVideoFrameTimes(gyro.videoFrameTimesUs),
			};
		}
		return;
	}
	// The format provider can declare the video clock during asset normalization.
	const normalized = Object.assign(
		{},
		asset,
		...injectionDispatcher.dispatch("media.normalizeAsset", { asset }),
	);
	const normalizedGyro = normalized.gyro as GyroMetadata | null;
	const insvExposureTiming =
		freshImport &&
		asset.name.toLowerCase().endsWith(".insv") &&
		hasInsvExposureClock(gyro);
	if (
		!normalizedGyro?.imuTimestampsVideoRelative &&
		!gyro.frameTimestampAnchor &&
		!insvExposureTiming
	)
		return;
	try {
		const times = await probeVideoFrameTimesUs(asset.source, asset.duration);
		if (times.length > 0)
			asset.gyro = { ...gyro, videoFrameTimesUs: encodeVideoFrameTimes(times) };
	} catch (error) {
		if (insvExposureTiming) {
			console.warn("[media-import] INSV frame timing unavailable", error);
			return;
		}
		// Required source timing must not silently become nominal-FPS timing.
		throw new Error("Video frame timing preparation failed", { cause: error });
	}
}

async function invalidateStoredTelemetry(
	assetId: string,
	signal?: AbortSignal,
): Promise<void> {
	invalidateGaugeChannels(assetId);
	try {
		await deleteTelemetry(assetId, signal);
	} finally {
		// A read started before the delete committed must not restore the old snapshot.
		invalidateGaugeChannels(assetId);
	}
}

export function registerNativeTelemetryTask(
	asset: MediaAsset,
	path: string,
	prepared: PreparedTelemetry,
): void {
	registerMediaAssetBackgroundTask({
		asset,
		task: {
			stages: [
				{
					id: "telemetry",
					async run({ signal, targetAssetId }) {
						try {
							const bytes = await readPreparedTelemetry(path, prepared, signal);
							const started = performance.now();
							await storeTelemetryTransport(
								targetAssetId,
								bytes,
								signal,
								prepared.token,
							);
							invalidateGaugeChannels(targetAssetId);
							signal.throwIfAborted();
							console.debug("[media-import] telemetry-store", {
								bytes: bytes.length,
								durationMs: performance.now() - started,
							});
							return await preparedTelemetryMetadata(
								prepared,
								{
									id: targetAssetId,
									name: asset.name,
									width: asset.width,
									height: asset.height,
									gyro: asset.gyro,
								},
								true,
							);
						} catch (error) {
							if (signal.aborted) return null;
							console.error("[media-import] telemetry failed", error);
							await invalidateStoredTelemetry(targetAssetId, signal);
							signal.throwIfAborted();
							return {
								gyro: null,
								gps: null,
								telemetryStatus: "failed",
								telemetryError:
									error instanceof Error ? error.message : String(error),
							};
						}
					},
				},
			],
		},
	});
}

/** Reopening uses the host fingerprint cache and does not materialize large tracks. */
export async function restoreMediaAssetBackgroundTasks(
	asset: MediaAsset,
	signal?: AbortSignal,
): Promise<MediaAsset> {
	signal?.throwIfAborted();
	const path = telemetrySourcePath(asset.source);
	if (asset.type !== "video" || !path) return asset;
	try {
		const prepared =
			takePreparedSourceTelemetry(asset.source, path) ??
			(await preparePathTelemetry(path));
		signal?.throwIfAborted();
		const stored = await loadTelemetryMeta(asset.id);
		signal?.throwIfAborted();
		// The token fingerprints the parser as well as the source; a parser upgrade
		// must not mark older persisted tracks ready merely because the file is unchanged.
		const ready = stored?.sourceFingerprint === prepared.token;
		if (!ready) await invalidateStoredTelemetry(asset.id, signal);
		const metadata = await preparedTelemetryMetadata(
			prepared,
			{
				id: asset.id,
				name: asset.name,
				width: asset.width,
				height: asset.height,
				gyro:
					asset.telemetryFingerprint === prepared.token
						? asset.gyro
						: undefined,
			},
			ready,
		);
		const existingGyro = asset.gyro as GyroMetadata | undefined;
		const restoredGyro = metadata.gyro as GyroMetadata | undefined;
		if (existingGyro && restoredGyro) {
			if (existingGyro.frameTimestampAnchor === undefined)
				delete restoredGyro.frameTimestampAnchor;
			else
				restoredGyro.frameTimestampAnchor = existingGyro.frameTimestampAnchor;
		}
		const restored = { ...asset, ...metadata };
		await attachVideoFrameTimes(
			restored,
			hasInsvExposureClock(existingGyro) && !!existingGyro?.videoFrameTimesUs,
		);
		signal?.throwIfAborted();
		if (!ready) registerNativeTelemetryTask(restored, path, prepared);
		return restored;
	} catch (error) {
		if (signal?.aborted) throw error;
		console.debug("[media-import] restored telemetry unavailable", error);
		await invalidateStoredTelemetry(asset.id, signal);
		return {
			...asset,
			gyro: null,
			gps: null,
			telemetryStatus: "failed",
			telemetryError: error instanceof Error ? error.message : String(error),
		};
	}
}
