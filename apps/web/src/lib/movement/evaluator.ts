import { type MovementRange, validateMovementRange } from "@rimecut/api/shared";
import type { ElementAnimations } from "@/lib/animation/types";
import { resolveAnimationPathValueAtTime } from "@/lib/animation/resolve";
import { generateUUID } from "@/utils/id";
import {
	compileMovementTrack as wasmCompileTrack,
	evaluateCompiledMovement as wasmEvaluateCompiledMovement,
	evaluateCompiledDiscreteMovement as wasmEvaluateCompiledDiscreteMovement,
	releaseCompiledMovementTrack as wasmReleaseCompiledTrack,
	sampleCubicBezierWasm,
	prepareMovementSplit,
	type MovementRange as WasmMovementRange,
} from "rimecut-wasm";

const MAX_COMPILED_TRACKS = 64;

interface CompiledEntry {
	handle: number;
}

const compiledTrackLru = new Map<readonly MovementRange[], CompiledEntry>();

/**
 * Compiles a movement ranges descriptor into a Rust-managed track handle once.
 * Preserves allocation discipline with a bounded LRU cache that deterministically
 * releases evicted handles. Fails visibly if WASM is uninitialized or invalid.
 */
export function getOrCompileMovementTrack(
	movements: readonly MovementRange[] | undefined,
): number | null {
	if (!movements || movements.length === 0) return null;

	const existing = compiledTrackLru.get(movements);
	if (existing !== undefined) {
		// Refresh LRU position
		compiledTrackLru.delete(movements);
		compiledTrackLru.set(movements, existing);
		return existing.handle;
	}

	// Evict oldest handle if at capacity
	if (compiledTrackLru.size >= MAX_COMPILED_TRACKS) {
		const oldestKey = compiledTrackLru.keys().next().value;
		if (oldestKey !== undefined) {
			const oldestEntry = compiledTrackLru.get(oldestKey);
			compiledTrackLru.delete(oldestKey);
			if (oldestEntry) {
				wasmReleaseCompiledTrack({ handle: oldestEntry.handle });
			}
		}
	}
	const wasmMovements = movements.map((m) => ({
		...m,
		channels:
			m.channels instanceof Map
				? m.channels
				: new Map(Object.entries(m.channels)),
		params:
			m.params instanceof Map
				? m.params
				: new Map(Object.entries(m.params ?? {})),
	})) as unknown as WasmMovementRange[];

	const handle = wasmCompileTrack({ movements: wasmMovements });
	compiledTrackLru.set(movements, { handle });
	return handle;
}

/**
 * Samples a CSS-style cubic bezier curve at normalized time `t` via canonical Rust WASM evaluator.
 * Fails visibly if WASM is uninitialized.
 */
export function sampleCubicBezier(
	easing:
		| readonly [number, number, number, number]
		| [number, number, number, number],
	t: number,
): number {
	return sampleCubicBezierWasm({
		easing: easing as [number, number, number, number],
		t,
	});
}

/**
 * Deterministically evaluates active or holding movement range for a scalar channel via Rust WASM.
 * Single canonical compiled WASM path with bounded allocation discipline.
 */
export function evaluateMovement({
	movements,
	propertyPath,
	localTime,
	fallbackValue,
}: {
	movements: readonly MovementRange[] | undefined;
	propertyPath: string;
	localTime: number;
	fallbackValue?: number;
}): number | undefined {
	if (!movements || movements.length === 0) return fallbackValue;

	const handle = getOrCompileMovementTrack(movements);
	if (handle === null) return fallbackValue;

	const res = wasmEvaluateCompiledMovement({
		handle,
		propertyPath,
		localTime,
		fallbackValue,
	});
	return res ?? undefined;
}

/**
 * Deterministically evaluates active or holding movement range for a discrete param via Rust WASM.
 */
export function evaluateDiscreteMovement({
	movements,
	propertyPath,
	localTime,
}: {
	movements: readonly MovementRange[] | undefined;
	propertyPath: string;
	localTime: number;
}): string | boolean | number | undefined {
	if (!movements || movements.length === 0) return undefined;

	const handle = getOrCompileMovementTrack(movements);
	if (handle === null) return undefined;

	const res = wasmEvaluateCompiledDiscreteMovement({
		handle,
		propertyPath,
		localTime,
	});
	return res ?? undefined;
}

/**
 * Movement-aware scalar parameter resolver combining movements and timeline animations.
 * Pure function: imports only direct animation/resolve path, no EditorCore barrel dependencies.
 */
export function resolveMovementParam({
	movements,
	animations,
	propertyPath,
	localTime,
	fallbackValue,
}: {
	movements?: readonly MovementRange[];
	animations?: ElementAnimations | Record<string, unknown>;
	propertyPath: string;
	localTime: number;
	fallbackValue: number;
}): number {
	const movementValue = evaluateMovement({
		movements,
		propertyPath,
		localTime,
	});
	if (movementValue !== undefined) {
		return movementValue;
	}
	return resolveAnimationPathValueAtTime({
		animations: animations as ElementAnimations | undefined,
		propertyPath,
		localTime,
		fallbackValue,
	});
}

/**
 * Movement-aware discrete parameter resolver combining movements and fallback values.
 */
export function resolveMovementDiscreteParam({
	movements,
	propertyPath,
	localTime,
	fallbackValue,
}: {
	movements?: readonly MovementRange[];
	propertyPath: string;
	localTime: number;
	fallbackValue: string | boolean | number;
}): string | boolean | number {
	const discreteValue = evaluateDiscreteMovement({
		movements,
		propertyPath,
		localTime,
	});
	if (discreteValue !== undefined) {
		return discreteValue;
	}
	return fallbackValue;
}

/**
 * Splits movement ranges at element-local split time, preserving cut continuity and hold states.
 */
export function splitMovementsAtTime({
	movements,
	splitTime,
}: {
	movements: readonly MovementRange[] | undefined;
	splitTime: number;
}): {
	leftMovements: MovementRange[] | undefined;
	rightMovements: MovementRange[] | undefined;
} {
	if (!movements || movements.length === 0) {
		return { leftMovements: undefined, rightMovements: undefined };
	}
	// Materialize continuous gaps so a cut preserves the original Bézier window.
	const prepared = prepareMovementSplit(movements as WasmMovementRange[]).map(
		(range) => {
			const normalized = {
				...range,
				channels:
					range.channels instanceof Map
						? Object.fromEntries(range.channels)
						: range.channels,
				params:
					range.params instanceof Map
						? Object.fromEntries(range.params)
						: (range.params ?? {}),
			};
			validateMovementRange(normalized);
			return normalized;
		},
	);

	const leftMovements: MovementRange[] = [];
	const rightMovements: MovementRange[] = [];
	let lastCompletedLeftRange: MovementRange | null = null;

	for (const range of prepared) {
		const rangeStart = range.startTime;
		const rangeEnd = range.startTime + range.duration;

		if (rangeEnd <= splitTime) {
			leftMovements.push({ ...range });
			lastCompletedLeftRange = range;
		} else if (rangeStart < splitTime && splitTime < rangeEnd) {
			const leftDuration = splitTime - rangeStart;
			const rightDuration = rangeEnd - splitTime;
			const curveSpan = range.curveEnd - range.curveStart;
			const frac = range.duration > 0 ? leftDuration / range.duration : 1;
			const cutCurve = range.curveStart + frac * curveSpan;

			leftMovements.push({
				...range,
				id: generateUUID(),
				startTime: rangeStart,
				duration: leftDuration,
				curveStart: range.curveStart,
				curveEnd: cutCurve,
			});
			rightMovements.push({
				...range,
				id: generateUUID(),
				startTime: 0,
				duration: rightDuration,
				curveStart: cutCurve,
				curveEnd: range.curveEnd,
			});
		} else {
			rightMovements.push({
				...range,
				id: generateUUID(),
				startTime: rangeStart - splitTime,
			});
		}
	}
	// A later range may animate only one channel. Carry every earlier held
	// channel across the cut, not only the last range's subset.
	if (lastCompletedLeftRange) {
		const channels: MovementRange["channels"] = {};
		const params: MovementRange["params"] = {};
		for (const range of leftMovements) {
			if (range.startTime + range.duration > splitTime) continue;
			for (const propertyPath of Object.keys(range.channels)) {
				const value = evaluateMovement({
					movements: [range],
					propertyPath,
					localTime: splitTime,
				});
				if (value !== undefined) channels[propertyPath] = [{ time: 0, value }];
			}
			Object.assign(params, range.params);
		}
		if (rightMovements[0]?.startTime === 0) {
			const first = rightMovements[0];
			rightMovements[0] = {
				...first,
				channels: { ...channels, ...first.channels },
				params: { ...params, ...first.params },
			};
		} else {
			lastCompletedLeftRange = { ...lastCompletedLeftRange, channels, params };
		}
	}

	// Preserve cut continuity: if the right clip does not begin with an active movement,
	// but a movement finished in the left clip, hold the terminal output in the right clip.
	if (rightMovements.length === 0 && lastCompletedLeftRange) {
		const hold = lastCompletedLeftRange;
		rightMovements.push({
			...hold,
			id: generateUUID(),
			startTime: 0,
			duration: 1,
			curveStart: hold.curveEnd,
			curveEnd: hold.curveEnd,
		});
	} else if (
		rightMovements.length > 0 &&
		rightMovements[0].startTime > 0 &&
		lastCompletedLeftRange
	) {
		const hold = lastCompletedLeftRange;
		rightMovements.unshift({
			...hold,
			id: generateUUID(),
			startTime: 0,
			duration: Math.min(1, rightMovements[0].startTime),
			curveStart: hold.curveEnd,
			curveEnd: hold.curveEnd,
		});
	}

	return {
		leftMovements: leftMovements.length > 0 ? leftMovements : undefined,
		rightMovements: rightMovements.length > 0 ? rightMovements : undefined,
	};
}
