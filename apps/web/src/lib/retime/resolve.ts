import {
	compileRetimeMapping,
	evaluateCompiledRetimeClip,
	evaluateCompiledRetimeDuration,
	evaluateCompiledRetimeRate,
	evaluateCompiledRetimeRateAtSource,
	evaluateCompiledRetimeSource,
	getSourceTimesAtClipTimes as getSourceTimesAtClipTimesWasm,
	releaseCompiledRetime,
} from "rimecut-wasm";
import type { RetimeConfig, RetimeSpeedPoint } from "@/lib/timeline";
import { clampRetimeRate } from "@/lib/retime/rate";

type CurveRetime = Extract<RetimeConfig, { mode: "curve" }>;
const compiledByConfig = new WeakMap<CurveRetime, number>();
const activeHandles = new Set<number>();
const handleOrder: number[] = [];
const MAX_COMPILED_CURVES = 128;

function finiteUnit(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isFinite(value) && value > 0
		? value
		: fallback;
}

function isCurve(retime: RetimeConfig | undefined): retime is CurveRetime {
	return retime?.mode === "curve";
}
function compiledHandle({ retime }: { retime: CurveRetime }): number {
	const existing = compiledByConfig.get(retime);
	if (existing !== undefined && activeHandles.has(existing)) return existing;
	if (existing !== undefined) compiledByConfig.delete(retime);
	const handle = compileRetimeMapping({ points: retime.points });
	if (!Number.isFinite(handle) || handle < 1)
		throw new Error("Failed to compile retime curve");
	if (activeHandles.size >= MAX_COMPILED_CURVES) {
		const oldest = handleOrder.shift();
		if (oldest !== undefined) {
			releaseCompiledRetime({ handle: oldest });
			activeHandles.delete(oldest);
		}
	}
	compiledByConfig.set(retime, handle);
	activeHandles.add(handle);
	handleOrder.push(handle);
	return handle;
}

export function getSourceTimeAtClipTime({
	clipTime,
	retime,
	sourceStart = 0,
	timeScale = 1,
}: {
	clipTime: number;
	retime?: RetimeConfig;
	sourceStart?: number;
	timeScale?: number;
}): number {
	if (!isCurve(retime))
		return clipTime * clampRetimeRate({ rate: retime?.rate ?? 1 });
	const scale = finiteUnit(timeScale, 1);
	const value = evaluateCompiledRetimeSource({
		handle: compiledHandle({ retime }),
		clipTime,
		sourceStart,
		timeScale: scale,
	});
	if (value === undefined || !Number.isFinite(value))
		throw new Error("Failed to resolve retime source time");
	return value;
}

export function getClipTimeAtSourceTime({
	sourceTime,
	retime,
	sourceStart = 0,
	timeScale = 1,
}: {
	sourceTime: number;
	retime?: RetimeConfig;
	sourceStart?: number;
	timeScale?: number;
}): number {
	if (!isCurve(retime))
		return sourceTime / clampRetimeRate({ rate: retime?.rate ?? 1 });
	const scale = finiteUnit(timeScale, 1);
	const value = evaluateCompiledRetimeClip({
		handle: compiledHandle({ retime }),
		sourceTime,
		sourceStart,
		timeScale: scale,
	});
	if (value === undefined || !Number.isFinite(value))
		throw new Error("Failed to resolve retime clip time");
	return value;
}

export function getEffectiveRateAt({
	clipTime = 0,
	retime,
	sourceStart = 0,
	timeScale = 1,
}: {
	clipTime?: number;
	retime?: RetimeConfig;
	sourceStart?: number;
	timeScale?: number;
}): number {
	if (!isCurve(retime)) return clampRetimeRate({ rate: retime?.rate ?? 1 });
	const scale = finiteUnit(timeScale, 1);
	const value = evaluateCompiledRetimeRate({
		handle: compiledHandle({ retime }),
		clipTime,
		sourceStart,
		timeScale: scale,
	});
	if (value === undefined || !Number.isFinite(value))
		throw new Error("Failed to resolve retime rate");
	return value;
}

export function getEffectiveRateAtSource({
	sourceTime,
	retime,
	timeScale = 1,
}: {
	sourceTime: number;
	retime?: RetimeConfig;
	timeScale?: number;
}): number {
	if (!isCurve(retime)) return clampRetimeRate({ rate: retime?.rate ?? 1 });
	const scale = finiteUnit(timeScale, 1);
	const value = evaluateCompiledRetimeRateAtSource({
		handle: compiledHandle({ retime }),
		sourceTime,
		timeScale: scale,
	});
	if (value === undefined || !Number.isFinite(value))
		throw new Error("Failed to resolve retime source rate");
	return value;
}

export function getTimelineDurationForSourceSpan({
	sourceSpan,
	retime,
	sourceStart = 0,
	timeScale = 1,
}: {
	sourceSpan: number;
	retime?: RetimeConfig;
	sourceStart?: number;
	timeScale?: number;
}): number {
	if (sourceSpan <= 0) return 0;
	if (!isCurve(retime))
		return sourceSpan / clampRetimeRate({ rate: retime?.rate ?? 1 });
	const scale = finiteUnit(timeScale, 1);
	const value = evaluateCompiledRetimeDuration({
		handle: compiledHandle({ retime }),
		sourceTime: sourceSpan,
		sourceStart,
		timeScale: scale,
	});
	if (value === undefined || !Number.isFinite(value))
		throw new Error("Failed to resolve retime duration");
	return value;
}

export function getSourceTimesAtClipTimes({
	clipTimes,
	retime,
	sourceStart = 0,
	timeScale = 1,
}: {
	clipTimes: Float64Array;
	retime?: RetimeConfig;
	sourceStart?: number;
	timeScale?: number;
}): Float64Array {
	if (!isCurve(retime)) {
		const rate = clampRetimeRate({ rate: retime?.rate ?? 1 });
		return Float64Array.from(clipTimes, (clipTime) => clipTime * rate);
	}
	const scale = finiteUnit(timeScale, 1);
	const result = getSourceTimesAtClipTimesWasm({
		handle: compiledHandle({ retime }),
		clipTimes: Array.from(clipTimes),
		sourceStart,
		timeScale: scale,
	});
	if (!result) throw new Error("Failed to resolve batched retime source times");
	return result instanceof Float64Array ? result : Float64Array.from(result);
}

/** Release all compiled handles owned by a project/editor runtime. */
export function releaseCompiledRetimeMappings(): void {
	for (const handle of activeHandles) releaseCompiledRetime({ handle });
	activeHandles.clear();
	handleOrder.length = 0;
}

export function normalizeRetime({
	retime,
}: {
	retime?: RetimeConfig;
}): RetimeConfig | undefined {
	if (!retime) return undefined;
	if (retime.mode !== "curve") {
		const rate = clampRetimeRate({ rate: retime.rate });
		return {
			rate,
			...(retime.maintainPitch === undefined
				? {}
				: { maintainPitch: retime.maintainPitch }),
		};
	}
	if (retime.points.length === 0)
		return {
			rate: 1,
			...(retime.maintainPitch === undefined
				? {}
				: { maintainPitch: retime.maintainPitch }),
		};
	const points = retime.points.map((point): RetimeSpeedPoint => {
		if (
			!point.id ||
			!Number.isFinite(point.sourceTime) ||
			!Number.isFinite(point.rate)
		)
			throw new Error("Retime points require finite id, sourceTime and rate");
		for (const handle of [point.leftHandle, point.rightHandle]) {
			if (
				handle &&
				(!Number.isFinite(handle.dt) || !Number.isFinite(handle.dv))
			)
				throw new Error("Retime handles require finite dt and dv");
		}
		return { ...point, rate: clampRetimeRate({ rate: point.rate }) };
	});
	points.sort((a, b) => a.sourceTime - b.sourceTime);
	const normalized: RetimeSpeedPoint[] = [];
	const ids = new Set<string>();
	for (const point of points) {
		const previous = normalized[normalized.length - 1];
		if (previous?.sourceTime === point.sourceTime) {
			ids.delete(previous.id);
			normalized[normalized.length - 1] = point;
		} else normalized.push(point);
		if (ids.has(point.id))
			throw new Error(`Duplicate retime point id ${point.id}`);
		ids.add(point.id);
	}
	return {
		mode: "curve",
		points: normalized,
		...(retime.maintainPitch === undefined
			? {}
			: { maintainPitch: retime.maintainPitch }),
	};
}
