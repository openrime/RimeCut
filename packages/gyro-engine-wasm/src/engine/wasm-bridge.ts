import { loadVideoFrameTimes } from "./frame-timing";
import {
	loadExposureTrack,
	loadCurrentOrientations,
	loadImuSamples,
	loadQuaternions,
	findLensPreset,
} from "@rimecut/media-telemetry";
import type { GyroWasmModule } from "../wasm-runtime";
import { loadGyroWasm } from "../wasm-runtime";
import type { GyroMetadata } from "../types";
import {
	buildSmoothParams,
	needsReSmooth,
	needsReTransform,
	packFrameReadoutTime,
} from "./params";
import type { GyroStabilizerRuntimeParams } from "@rimecut/gyro-contract";
export type { GyroStabilizerRuntimeParams as StabilizerParams } from "@rimecut/gyro-contract";

type StabilizerEngineInstance = InstanceType<
	GyroWasmModule["StabilizerEngine"]
>;

let wasmModule: GyroWasmModule | null = null;

const engines = new Map<string, StabilizerEngineInstance>();
const lastParamsMap = new Map<string, GyroStabilizerRuntimeParams>();
const exposureTracks = new Map<
	string,
	Array<{ timestamp_us: number; shutterSpeed?: number }>
>();

export function getExposureTimeMs(
	assetId: string,
	timestampUs: number,
): number {
	const samples = exposureTracks.get(assetId);
	if (!samples?.length) return 0;
	let low = 0;
	let high = samples.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (samples[mid].timestamp_us <= timestampUs) low = mid + 1;
		else high = mid;
	}
	const shutterSpeed = samples[Math.max(0, low - 1)].shutterSpeed;
	return typeof shutterSpeed === "number" && shutterSpeed > 0
		? shutterSpeed * 1000
		: 0;
}

export async function initWasm(): Promise<GyroWasmModule> {
	if (wasmModule) return wasmModule;
	wasmModule = await loadGyroWasm();
	return wasmModule;
}

export function smoothingFocalDenominator(
	projectionModel: NonNullable<
		GyroMetadata["dualLensCalibration"]
	>["projectionModel"],
	xi: number,
): number {
	return xi > 0 &&
		(projectionModel === "mei" || projectionModel === "double-sphere")
		? 1 + xi
		: 1;
}

export async function createStabilizerEngine(
	assetId: string,
	gyroMeta: GyroMetadata,
	fusionMethod = 1,
	gravityAssist = true,
) {
	if (fusionMethod !== 1) {
		throw new Error(`Unsupported Public gyro fusion method ${fusionMethod}`);
	}
	const cached = engines.get(assetId);
	if (cached) return cached;

	const wasm = await initWasm();
	if (!wasm.StabilizerEngine) {
		throw new Error("Gyro Stabilizer WASM does not export StabilizerEngine");
	}

	const videoFrameTimes = await loadVideoFrameTimes(assetId, gyroMeta);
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

	if (videoFrameTimes) engine.setVideoFrameTimes(videoFrameTimes);
	const exposure = await loadExposureTrack(assetId);
	if (exposure?.length) exposureTracks.set(assetId, exposure);

	engines.set(assetId, engine);
	return engine;
}

export function updateEngineParams(
	assetId: string,
	params: GyroStabilizerRuntimeParams,
): void {
	const engine = engines.get(assetId);
	if (!engine) return;

	const prev = lastParamsMap.get(assetId);
	const reIntegrate =
		!prev ||
		prev.fusionMethod !== params.fusionMethod ||
		prev.gravityAssist !== params.gravityAssist;
	const reSmooth = reIntegrate || needsReSmooth(prev, params);
	const reTransform = reSmooth || needsReTransform(prev, params);
	const shouldDump = params.dumpDebug === true && prev?.dumpDebug !== true;

	if (!reSmooth && !reTransform) {
		if (shouldDump) dumpPosesToFile(assetId, engine, true);
		lastParamsMap.set(assetId, { ...params });
		return;
	}

	engine.set_sync_offset(params.syncOffset);
	engine.set_sync_drift_ppm(params.syncDriftPpm ?? 0);

	if (reIntegrate) {
		engine.integrate(params.fusionMethod, params.gravityAssist);
	}

	if (reSmooth) {
		engine.smooth(params.smoothingMethod, buildSmoothParams(params));
	}

	if (reTransform) {
		const effectiveReadoutTime = packFrameReadoutTime(params);
		engine.compute_transforms(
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

	if (shouldDump) dumpPosesToFile(assetId, engine, true);

	lastParamsMap.set(assetId, { ...params });
}

export function updateEngineSmoothOnly(
	assetId: string,
	params: GyroStabilizerRuntimeParams,
): void {
	const engine = engines.get(assetId);
	if (!engine) return;

	const prev = lastParamsMap.get(assetId);
	const reIntegrate =
		!prev ||
		prev.fusionMethod !== params.fusionMethod ||
		prev.gravityAssist !== params.gravityAssist;
	const shouldDump = params.dumpDebug === true && prev?.dumpDebug !== true;
	engine.set_sync_offset(params.syncOffset);
	engine.set_sync_drift_ppm(params.syncDriftPpm ?? 0);
	if (!reIntegrate && !needsReSmooth(prev, params)) {
		if (shouldDump) dumpPosesToFile(assetId, engine, true);
		lastParamsMap.set(assetId, { ...params });
		return;
	}

	if (reIntegrate) {
		engine.integrate(params.fusionMethod, params.gravityAssist);
	}

	engine.smooth(params.smoothingMethod, buildSmoothParams(params));
	if (shouldDump) dumpPosesToFile(assetId, engine, true);

	lastParamsMap.set(assetId, { ...params });
}

const dumpedPoses = new Set<string>();

/** 下载一个文本文件 */
function downloadText(
	filename: string,
	content: string,
	mimeType = "text/csv",
): void {
	const blob = new Blob([content], { type: mimeType });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	URL.revokeObjectURL(url);
}

/** 导出积分结果和 smooth 结果为两个独立 CSV 文件。
 *  默认每个 asset 只 dump 一次；force=true 强制重导（调试用）。 */
export function dumpPosesToFile(
	assetId: string,
	engine: unknown,
	force = false,
): void {
	if (typeof document === "undefined") return;
	const e = engine as {
		dumpOrigCsv?: () => string;
		dumpSmoothedCsv?: () => string;
	};
	if (
		typeof e.dumpOrigCsv !== "function" ||
		typeof e.dumpSmoothedCsv !== "function"
	) {
		console.warn(
			"[gyro-stabilizer] dumpOrigCsv/dumpSmoothedCsv 不存在 — WASM 未重新编译？",
		);
		return;
	}
	if (!force && dumpedPoses.has(assetId)) {
		console.log(
			"[gyro-stabilizer] dumpPosesToFile 已导出过，跳过（force=true 重导）:",
			assetId,
		);
		return;
	}
	const origCsv = e.dumpOrigCsv();
	const smoothedCsv = e.dumpSmoothedCsv();
	dumpedPoses.add(assetId);
	downloadText(`orig-${assetId}.csv`, origCsv);
	downloadText(`smoothed-${assetId}.csv`, smoothedCsv);
	console.log(
		`[gyro-stabilizer] dumpPosesToFile: ${assetId} 已下载 orig(${origCsv.length}B) + smoothed(${smoothedCsv.length}B)`,
	);
}

/** 手动触发姿态导出（控制台调试）：__rimecut_dumpPoses("assetId", true)。 */
(globalThis as Record<string, unknown>).__rimecut_dumpPoses = (
	assetId: string,
	force = false,
): void => {
	const engine = engines.get(assetId);
	if (!engine) {
		console.warn(
			"[gyro-stabilizer] __rimecut_dumpPoses: no engine for",
			assetId,
			"; 已知:",
			Array.from(engines.keys()),
		);
		return;
	}
	dumpPosesToFile(assetId, engine, force);
};

export async function ensureEngineReady(
	assetId: string,
	gyroMeta: GyroMetadata,
	params?: GyroStabilizerRuntimeParams,
): Promise<StabilizerEngineInstance> {
	const engine = await createStabilizerEngine(
		assetId,
		gyroMeta,
		params?.fusionMethod,
		params?.gravityAssist,
	);

	if (params) {
		updateEngineParams(assetId, params);
	}

	if (params?.dumpDebug) {
		console.debug("[gyro-stabilizer] Engine ready:", engine.debugDump());
		dumpPosesToFile(assetId, engine);
	}

	return engine;
}

export function getStabilizerEngine(assetId: string) {
	return engines.get(assetId);
}

export function disposeStabilizerEngine(assetId: string): void {
	const engine = engines.get(assetId);
	if (engine) {
		if (typeof engine.free === "function") {
			engine.free();
		}
		engines.delete(assetId);
		lastParamsMap.delete(assetId);
		exposureTracks.delete(assetId);
	}
}

export function disposeAllEngines(): void {
	for (const [id] of engines) {
		disposeStabilizerEngine(id);
	}
}
