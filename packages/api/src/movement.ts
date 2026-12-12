export interface MovementKey {
	readonly time: number;
	readonly value: number;
	readonly easing?:
		| readonly [number, number, number, number]
		| [number, number, number, number];
}

export interface MovementPreset {
	readonly id: string;
	readonly label: string;
	readonly category: string;
	/** Duration in media ticks (120,000 / sec). */
	readonly duration: number;
	readonly channels: Record<string, MovementKey[]>;
	/** Channels expressed as offsets from the resolved insertion pose. */
	readonly relativeChannels?: readonly string[];
	readonly params: Record<string, string | boolean | number>;
	/** URL to video preview (optional). */
	readonly previewVideo?: string;
	/** URL to video poster/thumbnail (optional). */
	readonly thumbnail?: string;
}

export interface MovementRange {
	readonly id: string;
	readonly presetId: string;
	readonly label: string;
	/** Start time on the element local timeline, in media ticks. */
	readonly startTime: number;
	/** Duration of the range in media ticks. */
	readonly duration: number;
	/** Normalized window start [0..1] in the preset curve. */
	readonly curveStart: number;
	/** Normalized window end [0..1] in the preset curve. */
	readonly curveEnd: number;
	/** Outgoing gap easing, from this visible endpoint to the next range. */
	readonly transitionEasing?: readonly [number, number, number, number];
	readonly channels: Record<string, MovementKey[]>;
	readonly params: Record<string, string | boolean | number>;
}

export function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

export function validateMovementKey(key: unknown): asserts key is MovementKey {
	if (!key || typeof key !== "object") {
		throw new Error("MovementKey must be an object");
	}
	const candidate = key as Partial<MovementKey>;
	if (
		!isFiniteNumber(candidate.time) ||
		candidate.time < 0 ||
		candidate.time > 1
	) {
		throw new Error(
			`MovementKey time must be a finite number in [0, 1], got ${candidate.time}`,
		);
	}
	if (!isFiniteNumber(candidate.value)) {
		throw new Error(
			`MovementKey value must be a finite number, got ${candidate.value}`,
		);
	}
	if (candidate.easing !== undefined) {
		if (
			!Array.isArray(candidate.easing) ||
			candidate.easing.length !== 4 ||
			!candidate.easing.every(isFiniteNumber)
		) {
			throw new Error(
				"MovementKey easing must be a 4-element finite number tuple [x1, y1, x2, y2]",
			);
		}
		if (
			candidate.easing[0] < 0 ||
			candidate.easing[0] > 1 ||
			candidate.easing[2] < 0 ||
			candidate.easing[2] > 1
		) {
			throw new Error(
				"MovementKey easing control points x1 and x2 must be within [0, 1]",
			);
		}
	}
}

export function validateMovementRange(
	range: unknown,
): asserts range is MovementRange {
	if (!range || typeof range !== "object") {
		throw new Error("MovementRange must be an object");
	}
	const candidate = range as Partial<MovementRange>;
	if (typeof candidate.id !== "string" || !candidate.id) {
		throw new Error("MovementRange id must be a non-empty string");
	}
	if (typeof candidate.presetId !== "string" || !candidate.presetId) {
		throw new Error("MovementRange presetId must be a non-empty string");
	}
	if (typeof candidate.label !== "string") {
		throw new Error("MovementRange label must be a string");
	}
	if (!isFiniteNumber(candidate.startTime) || candidate.startTime < 0) {
		throw new Error(
			`MovementRange startTime must be a non-negative finite number, got ${candidate.startTime}`,
		);
	}
	if (!isFiniteNumber(candidate.duration) || candidate.duration <= 0) {
		throw new Error(
			`MovementRange duration must be a positive finite number, got ${candidate.duration}`,
		);
	}
	if (
		!isFiniteNumber(candidate.curveStart) ||
		candidate.curveStart < 0 ||
		candidate.curveStart > 1
	) {
		throw new Error(
			`MovementRange curveStart must be in [0, 1], got ${candidate.curveStart}`,
		);
	}
	if (
		!isFiniteNumber(candidate.curveEnd) ||
		candidate.curveEnd < 0 ||
		candidate.curveEnd > 1
	) {
		throw new Error(
			`MovementRange curveEnd must be in [0, 1], got ${candidate.curveEnd}`,
		);
	}
	if (candidate.curveStart > candidate.curveEnd) {
		throw new Error(
			`MovementRange curveStart (${candidate.curveStart}) cannot exceed curveEnd (${candidate.curveEnd})`,
		);
	}
	if (candidate.transitionEasing !== undefined) {
		validateMovementKey({
			time: 0,
			value: 0,
			easing: candidate.transitionEasing,
		});
	}
	if (
		!candidate.channels ||
		typeof candidate.channels !== "object" ||
		Array.isArray(candidate.channels)
	) {
		throw new Error(
			"MovementRange channels must be a Record object, not an array",
		);
	}
	for (const [channelName, keys] of Object.entries(candidate.channels)) {
		if (!Array.isArray(keys) || keys.length === 0) {
			throw new Error(
				`MovementRange channel '${channelName}' must contain a non-empty array of keys`,
			);
		}
		for (let i = 0; i < keys.length; i++) {
			validateMovementKey(keys[i]);
			if (i > 0 && keys[i].time <= keys[i - 1].time) {
				throw new Error(
					`MovementRange channel '${channelName}' key times must be strictly ascending with no duplicates; key ${i} time (${keys[i].time}) <= previous time (${keys[i - 1].time})`,
				);
			}
		}
	}
	if (
		!candidate.params ||
		typeof candidate.params !== "object" ||
		Array.isArray(candidate.params)
	) {
		throw new Error("MovementRange params must be an object, not an array");
	}
	for (const [paramKey, paramVal] of Object.entries(candidate.params)) {
		if (
			typeof paramVal !== "string" &&
			typeof paramVal !== "boolean" &&
			typeof paramVal !== "number"
		) {
			throw new Error(
				`MovementRange param '${paramKey}' must be a string, boolean, or number, got ${typeof paramVal}`,
			);
		}
		if (paramKey === "panorama.mode") {
			const validModes = ["little-planet", "erp"];
			if (!validModes.includes(paramVal as string)) {
				throw new Error(
					`MovementRange param 'panorama.mode' has invalid value: '${paramVal}'`,
				);
			}
		}
	}
}

export function validateMovementPreset(
	preset: unknown,
): asserts preset is MovementPreset {
	if (!preset || typeof preset !== "object") {
		throw new Error("MovementPreset must be an object");
	}
	const candidate = preset as Partial<MovementPreset>;
	if (typeof candidate.id !== "string" || !candidate.id) {
		throw new Error("MovementPreset id must be a non-empty string");
	}
	if (typeof candidate.label !== "string") {
		throw new Error("MovementPreset label must be a string");
	}
	if (typeof candidate.category !== "string") {
		throw new Error("MovementPreset category must be a string");
	}
	if (!isFiniteNumber(candidate.duration) || candidate.duration <= 0) {
		throw new Error(
			`MovementPreset duration must be a positive finite number, got ${candidate.duration}`,
		);
	}
	if (
		!candidate.channels ||
		typeof candidate.channels !== "object" ||
		Array.isArray(candidate.channels)
	) {
		throw new Error(
			"MovementPreset channels must be a Record object, not an array",
		);
	}
	for (const [channelName, keys] of Object.entries(candidate.channels)) {
		if (!Array.isArray(keys) || keys.length === 0) {
			throw new Error(
				`MovementPreset channel '${channelName}' must contain a non-empty array of keys`,
			);
		}
		for (let i = 0; i < keys.length; i++) {
			validateMovementKey(keys[i]);
			if (i > 0 && keys[i].time <= keys[i - 1].time) {
				throw new Error(
					`MovementPreset channel '${channelName}' key times must be strictly ascending with no duplicates; key ${i} time (${keys[i].time}) <= previous time (${keys[i - 1].time})`,
				);
			}
		}
	}
	if (
		!candidate.params ||
		typeof candidate.params !== "object" ||
		Array.isArray(candidate.params)
	) {
		throw new Error("MovementPreset params must be an object, not an array");
	}
	for (const [paramKey, paramVal] of Object.entries(candidate.params)) {
		if (
			typeof paramVal !== "string" &&
			typeof paramVal !== "boolean" &&
			typeof paramVal !== "number"
		) {
			throw new Error(
				`MovementPreset param '${paramKey}' must be a string, boolean, or number, got ${typeof paramVal}`,
			);
		}
		if (paramKey === "panorama.mode") {
			if (paramVal !== "little-planet") {
				throw new Error(
					`MovementPreset param 'panorama.mode' has invalid value: '${paramVal}'`,
				);
			}
		}
	}
	if (
		candidate.previewVideo !== undefined &&
		(typeof candidate.previewVideo !== "string" ||
			candidate.previewVideo.trim() === "")
	) {
		throw new Error(
			"MovementPreset previewVideo must be a non-empty string when provided",
		);
	}
	if (
		candidate.thumbnail !== undefined &&
		(typeof candidate.thumbnail !== "string" ||
			candidate.thumbnail.trim() === "")
	) {
		throw new Error(
			"MovementPreset thumbnail must be a non-empty string when provided",
		);
	}
}
