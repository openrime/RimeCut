import type { SourceOrientationFrame } from "@rimecut/api";
import type { GyroPoseSession } from "@rimecut/gyro-contract";
import { frameReadoutCenterUs } from "@rimecut/gyro-engine-wasm";
import {
	loadImuSamples,
	loadQuaternions,
	loadCurrentOrientations,
} from "@rimecut/media-telemetry";
import { buildParams } from "./scene";
import { resolveGyroProviders, type GyroProviderPair } from "./pose-sessions";

type PoseSample = {
	orientation: readonly [number, number, number, number];
	sourceFrame?: SourceOrientationFrame;
	correction?: readonly [number, number, number, number];
};
type Entry = {
	assetId: string;
	providers: GyroProviderPair;
	ready: Promise<GyroPoseSession>;
	tail: Promise<unknown>;
	coverage: Promise<readonly [number, number] | null>;
	disposed: boolean;
};
const samples = new Map<string, Entry>();

function unit(
	q: readonly number[] | undefined,
): [number, number, number, number] | undefined {
	if (!q || q.length !== 4 || !q.every(Number.isFinite)) return;
	const length = Math.hypot(...q);
	if (length < 1e-12) return;
	return [q[0] / length, q[1] / length, q[2] / length, q[3] / length];
}

function dispose(entry: Entry) {
	entry.disposed = true;
	void entry.tail
		.catch(() => {})
		.then(() => entry.ready)
		.then((session) => entry.providers.fusion.release(session))
		.catch(() => {});
}

/** Read-only pose contexts never replace the image stabilizer's asset-keyed session. */
export function releaseSourcePoseSamples(assetId?: string): void {
	for (const [key, entry] of samples) {
		if (assetId !== undefined && entry.assetId !== assetId) continue;
		samples.delete(key);
		dispose(entry);
	}
}

async function coverage(
	assetId: string,
	gyro: Record<string, unknown>,
): Promise<readonly [number, number] | null> {
	const quats =
		gyro.hasQuaternions === true
			? await loadQuaternions(assetId)
			: gyro.hasCurrentOrientations === true
				? await loadCurrentOrientations(assetId)
				: null;
	const data = quats?.length ? quats : await loadImuSamples(assetId);
	if (!data?.length) return null;
	// Quaternion tracks and video-relative IMU keep their origin. Legacy IMU engines rebase the first sample.
	const origin =
		quats?.length || gyro.imuTimestampsVideoRelative === true
			? 0
			: data[0].timestamp_us;
	return [
		data[0].timestamp_us - origin,
		data[data.length - 1].timestamp_us - origin,
	];
}

/** Configuration-scoped, bounded provider sessions shared by compatible gauges. */
export async function sampleSourcePose(
	assetId: string,
	mediaAsset: Readonly<Record<string, unknown>>,
	params: Readonly<Record<string, unknown>>,
	timestampUs: number,
): Promise<PoseSample | null> {
	const gyro = mediaAsset.gyro as Record<string, unknown> | undefined;
	if (
		!Number.isFinite(timestampUs) ||
		!gyro ||
		(!gyro.hasImu && !gyro.hasQuaternions && !gyro.hasCurrentOrientations)
	)
		return null;
	const anchor = gyro.frameTimestampAnchor;
	const frameTimestampAnchor =
		anchor === "readout-start" ||
		anchor === "readout-center" ||
		anchor === "readout-end"
			? anchor
			: undefined;
	const providers = resolveGyroProviders();
	if (!providers.fusion.getSourceOrientation) return null;
	const runtime = buildParams(
		{ ...params, "gyro.enabled": true },
		{ ...mediaAsset },
	);
	const key = `${assetId}:${JSON.stringify([runtime, gyro])}`;
	let entry = samples.get(key);
	if (
		entry &&
		(entry.providers.fusion !== providers.fusion ||
			entry.providers.filter !== providers.filter)
	) {
		samples.delete(key);
		dispose(entry);
		entry = undefined;
	}
	if (!entry) {
		while (samples.size >= 8) {
			const oldest = samples.entries().next().value;
			if (!oldest) break;
			samples.delete(oldest[0]);
			dispose(oldest[1]);
		}
		const ready = providers.fusion
			.integrate(
				{
					assetId,
					sourceInfo:
						anchor === frameTimestampAnchor
							? gyro
							: { ...gyro, frameTimestampAnchor },
				},
				{ method: runtime.fusionMethod, gravityAssist: runtime.gravityAssist },
			)
			.then(async (session) => {
				try {
					await providers.fusion.updateParams(
						session,
						runtime,
						!!mediaAsset.panoramic,
					);
					return session;
				} catch (error) {
					providers.fusion.release(session);
					throw error;
				}
			});
		// Coverage reads and integration run together; retain the rejection for the awaited frame query.
		void ready.catch(() => {});
		entry = {
			assetId,
			providers,
			ready,
			tail: Promise.resolve(),
			coverage: coverage(assetId, gyro),
			disposed: false,
		};
		samples.set(key, entry);
	}
	const current = entry;
	// Refresh LRU without rebuilding a provider's integration or smoothing per frame.
	samples.delete(key);
	samples.set(key, current);
	const operation = current.tail
		.catch(() => {})
		.then(async () => {
			const [bounds, session] = await Promise.all([
				current.coverage,
				current.ready,
			]);
			const readout = runtime.frameReadoutTime;
			const queryUs =
				frameReadoutCenterUs(
					timestampUs,
					readout,
					frameTimestampAnchor ??
						(gyro.syncVideoTrack === 1 ? "readout-start" : "readout-end"),
				) -
				runtime.syncOffset * 1000;
			if (
				current.disposed ||
				!bounds ||
				queryUs < bounds[0] ||
				queryUs > bounds[1]
			)
				return null;
			await providers.fusion.prepareFrame?.(session, timestampUs);
			if (current.disposed) return null;
			const options = { readoutTimeMs: readout };
			const orientation = unit(
				providers.fusion.getSourceOrientation?.(session, timestampUs, options),
			);
			if (!orientation) return null;
			const correction =
				params["gyro.enabled"] === true
					? unit(providers.fusion.getCorrection(session, timestampUs, options))
					: undefined;
			return { orientation, correction, sourceFrame: session.sourceFrame };
		});
	current.tail = operation;
	try {
		return await operation;
	} catch (error) {
		if (samples.get(key) === current) {
			samples.delete(key);
			dispose(current);
		}
		throw error;
	}
}
