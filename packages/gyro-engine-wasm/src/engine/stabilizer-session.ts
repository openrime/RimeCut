import { frameReadoutQueryUs, loadVideoFrameTimes } from "./frame-timing";
/**
 * Instance-scoped stabilizer engine API (Wave 3 Stream A).
 *
 * `createStabilizerSession` builds one `StabilizerEngine` per (session,
 * asset) without registering it in the process-global engine map: the
 * provider that creates the session owns it, hands the framework an opaque
 * `GyroPoseSessionPayload`, and `disposeStabilizerSession` releases exactly
 * that engine. This is the engine seam behind
 * `compute.gyro.fusion/v1` session handles
 * (docs/plans/2026-09-11-wave3-production-authority-cutover.md Task 2).
 */

import {
	frameExposureCenterUs,
	loadExposureTrack,
	loadImuSamples,
	loadQuaternions,
	loadCurrentOrientations,
	findLensPreset,
	resolveFrameExposureTiming,
} from "@rimecut/media-telemetry";
import type { FrameExposureTiming } from "@rimecut/media-telemetry";
import type { GyroWasmModule } from "../wasm-runtime";
import { loadGyroWasm } from "../wasm-runtime";
import type { GyroMetadata } from "../types";
import type {
	GyroCorrectionOptions,
	GyroCorrectionQuaternion,
	GyroRollingShutterOptions,
	GyroStabilizerRuntimeParams,
} from "@rimecut/gyro-contract";
import { initWasm, smoothingFocalDenominator } from "./wasm-bridge";
import {
	buildSmoothParams,
	needsReSmooth,
	needsReTransform,
	packFrameReadoutTime,
} from "./params";

export type StabilizerEngineInstance = InstanceType<
	GyroWasmModule["StabilizerEngine"]
>;

export interface StabilizerSessionPayload {
	readonly engine: StabilizerEngineInstance;
	/** Compatibility for projects saved before the timestamp anchor was stored. */
	readonly isOsv?: boolean;
	readonly frameTimestampAnchor?: GyroMetadata["frameTimestampAnchor"];
	readonly frameExposureTiming?: FrameExposureTiming;
	/** INSV omni projection centers its row poses on the recorded exposure. */
	readonly frameCenterUsesExposure?: boolean;
	readonly exposureTrack: ReadonlyArray<{
		timestamp_us: number;
		shutterSpeed?: number;
	}>;
	lastParams?: GyroStabilizerRuntimeParams;
}

export async function createStabilizerSession(
	assetId: string,
	gyroMeta: GyroMetadata,
	fusionMethod: number,
	gravityAssist: boolean,
): Promise<StabilizerSessionPayload> {
	const wasm = await loadGyroWasm();
	if (!wasm.StabilizerEngine) {
		throw new Error("Gyro Stabilizer WASM does not export StabilizerEngine");
	}

	const [videoFrameTimes, exposureTrack] = await Promise.all([
		loadVideoFrameTimes(assetId, gyroMeta),
		loadExposureTrack(assetId),
	]);
	const frameExposureTiming = await resolveFrameExposureTiming(
		gyroMeta,
		exposureTrack,
	);
	let engine: StabilizerEngineInstance;

	if (gyroMeta.hasQuaternions || gyroMeta.hasCurrentOrientations) {
		const quats = gyroMeta.hasQuaternions
			? await loadQuaternions(assetId)
			: await loadCurrentOrientations(assetId);
		if (!quats || quats.length === 0) {
			throw new Error(`No quaternion samples found for asset: ${assetId}`);
		}
		const data = new Float64Array(quats.length * 5);
		for (let i = 0; i < quats.length; i++) {
			const q = quats[i];
			const offset = i * 5;
			data[offset] = q.timestamp_us;
			data[offset + 1] = q.w;
			data[offset + 2] = q.x;
			data[offset + 3] = q.y;
			data[offset + 4] = q.z;
		}
		engine = wasm.StabilizerEngine.fromQuaternions(data, quats.length);
		if (gyroMeta.hasImu) {
			const imuSamples = await loadImuSamples(assetId);
			if (!imuSamples?.length) {
				throw new Error(`No IMU samples found for asset: ${assetId}`);
			}
			const imuData = new Float64Array(imuSamples.length * 7);
			for (let i = 0; i < imuSamples.length; i++) {
				const sample = imuSamples[i];
				imuData.set(
					[sample.timestamp_us, ...sample.gyro, ...sample.accel],
					i * 7,
				);
			}
			engine.setRawImu(imuData, imuSamples.length);
		}
	} else if (gyroMeta.hasImu) {
		const imuSamples = await loadImuSamples(assetId);
		if (!imuSamples || imuSamples.length === 0) {
			throw new Error(`No IMU samples found for asset: ${assetId}`);
		}
		const data = new Float64Array(imuSamples.length * 7);
		for (let i = 0; i < imuSamples.length; i++) {
			const s = imuSamples[i];
			const offset = i * 7;
			data[offset] = s.timestamp_us;
			data[offset + 1] = s.gyro[0];
			data[offset + 2] = s.gyro[1];
			data[offset + 3] = s.gyro[2];
			data[offset + 4] = s.accel[0];
			data[offset + 5] = s.accel[1];
			data[offset + 6] = s.accel[2];
		}
		engine = new wasm.StabilizerEngine(data, imuSamples.length);
		engine.setImuTimestampsVideoRelative(
			gyroMeta.imuTimestampsVideoRelative === true,
		);
	} else {
		throw new Error(
			`No IMU or quaternion data available for asset: ${assetId}`,
		);
	}

	if (
		gyroMeta.hasImu &&
		!gyroMeta.hasQuaternions &&
		!gyroMeta.hasCurrentOrientations
	) {
		engine.integrate(fusionMethod, gravityAssist);
	}

	// Panorama projection stays in plugin-panorama. The stabilizer lens is only
	// used for Gyroflow's diagonal-FOV smoothing scale on dual-lens media.
	if (gyroMeta.dualLensCalibration) {
		const calibration = gyroMeta.dualLensCalibration;
		const l = calibration.primary;
		const denominator = smoothingFocalDenominator(
			calibration.projectionModel,
			l.xi,
		);
		engine.set_lens(
			l.fx / denominator,
			l.fy / denominator,
			l.cx,
			l.cy,
			0,
			0,
			0,
			0,
			l.calibWidth,
			l.calibHeight,
		);
	} else if (gyroMeta.lensProfile?.cameraMatrix) {
		const l = gyroMeta.lensProfile;
		const vw = gyroMeta.videoWidth ?? 3840;
		const vh = gyroMeta.videoHeight ?? 2880;
		const fx = l.cameraMatrix[0];
		const fy = l.cameraMatrix[1];
		const cx = l.cameraMatrix[2] || vw / 2;
		const cy = l.cameraMatrix[3] || vh / 2;
		const calibW = l.calibWidth || vw;
		const calibH = l.calibHeight || vh;
		engine.set_lens(
			fx,
			fy,
			cx,
			cy,
			l.distortionCoeffs?.[0] ?? 0,
			l.distortionCoeffs?.[1] ?? 0,
			l.distortionCoeffs?.[2] ?? 0,
			l.distortionCoeffs?.[3] ?? 0,
			calibW,
			calibH,
		);
	} else if (gyroMeta.cameraModel) {
		const preset = findLensPreset(
			gyroMeta.cameraModel,
			gyroMeta.videoWidth ?? 0,
			gyroMeta.videoHeight ?? 0,
		);
		if (preset) {
			console.warn(
				"[gyro-stabilizer] No telemetry lens, using preset:",
				gyroMeta.cameraModel,
			);
			engine.set_lens(
				preset.fx,
				preset.fy,
				preset.cx,
				preset.cy,
				preset.k[0],
				preset.k[1],
				preset.k[2],
				preset.k[3],
				preset.width,
				preset.height,
			);
		}
	}

	const smoothingFrameTimes = frameExposureTiming?.centers ?? videoFrameTimes;
	if (smoothingFrameTimes) engine.setVideoFrameTimes(smoothingFrameTimes);

	return {
		engine,
		exposureTrack: exposureTrack ?? [],
		frameExposureTiming,
		isOsv: gyroMeta.syncVideoTrack === 1,
		frameTimestampAnchor: gyroMeta.frameTimestampAnchor,
		frameCenterUsesExposure:
			gyroMeta.dualLensCalibration?.insvOmniV6?.length === 2,
	};
}

export function getSessionExposureTimeMs(
	payload: StabilizerSessionPayload,
	timestampUs: number,
): number {
	const samples = payload.exposureTrack;
	if (!samples?.length) return 0;
	let low = 0;
	let high = samples.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (samples[mid].timestamp_us <= timestampUs) low = mid + 1;
		else high = mid;
	}
	const shutterSpeed = samples[Math.max(0, low - 1)]?.shutterSpeed;
	return typeof shutterSpeed === "number" && shutterSpeed > 0
		? shutterSpeed * 1000
		: 0;
}

export function disposeStabilizerSession(
	payload: StabilizerSessionPayload,
): void {
	if (typeof payload.engine.free === "function") {
		payload.engine.free();
	}
}

export function sessionReintegrate(
	payload: StabilizerSessionPayload,
	fusionMethod: number,
	gravityAssist: boolean,
): void {
	payload.engine.integrate(fusionMethod, gravityAssist);
	payload.lastParams = undefined;
}

export function sessionSmooth(
	payload: StabilizerSessionPayload,
	method: number,
	params: Float64Array,
): void {
	payload.engine.smooth(method, params);
}

function poseQueryUs(
	payload: StabilizerSessionPayload,
	timestampUs: number,
	readoutMs: number,
): number {
	if (payload.frameExposureTiming)
		return frameReadoutQueryUs(
			frameExposureCenterUs(payload.frameExposureTiming, timestampUs),
			readoutMs,
			readoutMs,
			"readout-center",
		);
	return payload.frameTimestampAnchor
		? frameReadoutQueryUs(
				timestampUs,
				payload.lastParams?.frameReadoutTime ?? readoutMs,
				readoutMs,
				payload.frameTimestampAnchor,
			)
		: timestampUs + (payload.isOsv ? readoutMs * 1000 : 0);
}

export function sessionGetSourceOrientation(
	payload: StabilizerSessionPayload,
	timestampUs: number,
	options: GyroCorrectionOptions,
): GyroCorrectionQuaternion | undefined {
	const values = payload.engine.getSourceOrientation(
		poseQueryUs(payload, timestampUs, options.readoutTimeMs),
		options.readoutTimeMs,
	);
	return values.length === 4
		? [values[0], values[1], values[2], values[3]]
		: undefined;
}

export function sessionGetCorrection(
	payload: StabilizerSessionPayload,
	timestampUs: number,
	options: GyroCorrectionOptions,
): GyroCorrectionQuaternion | undefined {
	const exposureTimeMs =
		options.exposureTimeMs ?? getSessionExposureTimeMs(payload, timestampUs);
	const values = payload.engine.get_correction_quaternion(
		poseQueryUs(payload, timestampUs, options.readoutTimeMs),
		options.readoutTimeMs,
		exposureTimeMs,
	);
	if (!values || values.length < 4) return undefined;
	return [values[0], values[1], values[2], values[3]];
}

export function sessionGetRollingShutterCorrections(
	payload: StabilizerSessionPayload,
	timestampUs: number,
	options: GyroRollingShutterOptions,
): readonly number[] | undefined {
	let exposureTimeMs =
		options.exposureTimeMs ?? getSessionExposureTimeMs(payload, timestampUs);
	let readoutEndUs = poseQueryUs(payload, timestampUs, options.readoutTimeMs);
	if (
		options.target === "frame-center" &&
		payload.frameCenterUsesExposure &&
		!payload.frameExposureTiming
	) {
		// Decoder PTS can differ slightly from the recorded capture clock. Pick
		// the closest exposure record, including a record just after rounded PTS.
		const samples = payload.exposureTrack;
		let low = 0;
		let high = samples.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (samples[mid].timestamp_us < timestampUs) low = mid + 1;
			else high = mid;
		}
		const before = samples[low - 1];
		const after = samples[low];
		const exposure = !before
			? after
			: !after ||
					timestampUs - before.timestamp_us <= after.timestamp_us - timestampUs
				? before
				: after;
		const shutter = exposure?.shutterSpeed;
		exposureTimeMs =
			options.exposureTimeMs ??
			(typeof shutter === "number" && Number.isFinite(shutter) && shutter > 0
				? shutter * 1000
				: 0);
		// The engine API takes readout-end time. Studio's INSV row window is
		// centered on capture time minus half exposure, not half readout.
		readoutEndUs =
			(exposure?.timestamp_us ?? timestampUs) +
			(options.readoutTimeMs - exposureTimeMs) * 500;
	}
	const values =
		options.target === "frame-center"
			? payload.engine.get_rolling_shutter_corrections_to_frame_center(
					readoutEndUs,
					options.readoutTimeMs,
					options.direction,
					options.sampleCount,
					exposureTimeMs,
				)
			: payload.engine.get_rolling_shutter_corrections(
					readoutEndUs,
					options.readoutTimeMs,
					options.direction,
					options.sampleCount,
					exposureTimeMs,
				);
	if (!values || values.length < 4) return undefined;
	return Array.from(values);
}

export function sessionGetFrameTransform(
	payload: StabilizerSessionPayload,
	timestampUs: number,
): readonly number[] | undefined {
	const readoutMs = payload.lastParams?.rollingShutterEnabled
		? payload.lastParams.frameReadoutTime
		: 0;
	const params = payload.lastParams;
	const captureReadoutMs =
		params?.mode === "offline" && !params.panoramic
			? Math.max(0, params.frameReadoutTime)
			: readoutMs;
	const frameData = payload.engine.get_frame_transform(
		payload.frameExposureTiming || payload.frameTimestampAnchor
			? poseQueryUs(payload, timestampUs, readoutMs)
			: timestampUs +
					(payload.isOsv ? captureReadoutMs * 1000 : 0) -
					(captureReadoutMs - readoutMs) * 500,
		getSessionExposureTimeMs(payload, timestampUs),
	);
	if (!frameData || frameData.length < 25) return undefined;
	return Array.from(frameData);
}

export function sessionUpdateParams(
	payload: StabilizerSessionPayload,
	params: GyroStabilizerRuntimeParams,
	panoramic: boolean,
): void {
	if (params.smoothingMethod === 10 && params.panoramic !== panoramic)
		params = { ...params, panoramic };
	const prev = payload.lastParams;
	const reIntegrate =
		!prev ||
		prev.fusionMethod !== params.fusionMethod ||
		prev.gravityAssist !== params.gravityAssist;
	const reSmooth = reIntegrate || needsReSmooth(prev, params);
	const reTransform = reSmooth || needsReTransform(prev, params);

	if (!reSmooth && !reTransform) {
		payload.lastParams = { ...params };
		return;
	}

	payload.engine.set_sync_offset(params.syncOffset);
	payload.engine.set_sync_drift_ppm(params.syncDriftPpm ?? 0);

	if (reIntegrate) {
		payload.engine.integrate(params.fusionMethod, params.gravityAssist);
	}

	if (reSmooth) {
		payload.engine.smooth(
			params.smoothingMethod,
			buildSmoothParams(
				params,
				payload.frameExposureTiming
					? "readout-center"
					: payload.frameTimestampAnchor,
			),
		);
	}

	if (!panoramic && reTransform) {
		const effectiveReadoutTime = packFrameReadoutTime(params);
		payload.engine.compute_transforms(
			params.fps,
			params.duration * 1000,
			params.width,
			params.height,
			params.width,
			params.height,
			params.fov,
			effectiveReadoutTime,
			params.lensCorrectionAmount,
		);
	}

	payload.lastParams = { ...params };
}

export function sessionGetTimeOriginUs(
	payload: StabilizerSessionPayload,
): number | undefined {
	const engine = payload.engine as unknown as {
		getTimeOffsetUs?: () => number;
	};
	if (typeof engine.getTimeOffsetUs !== "function") return undefined;
	return engine.getTimeOffsetUs();
}

export async function ensureSessionWasm(): Promise<GyroWasmModule> {
	return initWasm();
}
