import { clampSphereCamera, sphereCameraMetrics } from "rimecut-wasm";
import type { DualLensCalibration } from "@rimecut/media-telemetry";
import {
	type PanoramaMode,
	DEFAULT_PANORAMA_MODE,
	PANORAMA_MODE_DEFAULTS,
} from "./constants";

export interface PanoramaDescriptor {
	mode: PanoramaMode;
	fov: number;
	avmDistance: number;
	distortion: number;
	pan: number;
	tilt: number;
	roll: number;
}

export function clampPanoramaProjection<
	T extends {
		mode: PanoramaMode;
		fov: number;
		distortion: number;
		avmDistance?: number;
	},
>(desc: T): T {
	if (desc.mode === "little-planet") {
		const [fov, distortion] = clampSphereCamera(desc.fov, desc.distortion);
		return fov === desc.fov && distortion === desc.distortion
			? desc
			: { ...desc, fov, distortion };
	}
	if (desc.mode === "avm") {
		if (!Number.isFinite(desc.fov)) {
			throw new Error(
				"Invalid panorama.fov: expected a finite number within 1–180.",
			);
		}
		const fov = Math.min(180, Math.max(1, desc.fov));
		const rawDistance = desc.avmDistance;
		if (rawDistance !== undefined && !Number.isFinite(rawDistance)) {
			throw new Error(
				"Invalid panorama.avmDistance: expected a finite number within 1–8.",
			);
		}
		const avmDistance =
			rawDistance === undefined
				? undefined
				: Math.min(8, Math.max(1, rawDistance));
		return fov === desc.fov && avmDistance === desc.avmDistance
			? desc
			: {
					...desc,
					fov,
					...(avmDistance === undefined ? {} : { avmDistance }),
				};
	}
	return desc;
}

export function readPanoramaFromParams({
	params,
	isPanoramic,
	allowOutOfDomainSphere = false,
}: {
	params: Record<string, unknown>;
	isPanoramic: boolean;
	allowOutOfDomainSphere?: boolean;
}): PanoramaDescriptor | undefined {
	if (!isPanoramic) return undefined;
	const mode =
		(params["panorama.mode"] as PanoramaMode) ?? DEFAULT_PANORAMA_MODE;
	if (mode !== "little-planet" && mode !== "erp" && mode !== "avm") {
		throw new Error(
			"Unsupported panorama camera. Create a new project and reimport the media.",
		);
	}
	const defaults = PANORAMA_MODE_DEFAULTS[mode];
	if (
		mode === "little-planet" &&
		(Object.hasOwn(params, "panorama.correction") ||
			Object.hasOwn(params, "panorama.viewFov") ||
			(Object.hasOwn(params, "panorama.fov") &&
				!Object.hasOwn(params, "panorama.distortion")))
	) {
		throw new Error(
			"Unsupported legacy panorama lens. Create a new project and reimport the media; the original project has not been changed.",
		);
	}
	for (const [key, minimum, maximum] of [
		...(mode === "little-planet"
			? ([
					["panorama.fov", 1, 359],
					["panorama.distortion", 0, 1],
				] as const)
			: []),
		...(mode === "avm"
			? ([
					["panorama.fov", 1, 180],
					["panorama.avmDistance", 1, 8],
				] as const)
			: []),
		["panorama.pan", -Infinity, Infinity],
		["panorama.tilt", -Infinity, Infinity],
		["panorama.roll", -Infinity, Infinity],
	] as readonly (readonly [string, number, number])[]) {
		if (!Object.hasOwn(params, key)) continue;
		const value = params[key];
		if (
			typeof value !== "number" ||
			!Number.isFinite(value) ||
			value < minimum ||
			value > maximum
		) {
			throw new Error(
				`Invalid ${key}: expected a finite number within ${minimum}–${maximum}.`,
			);
		}
	}
	let resolvedFov =
		typeof params["panorama.fov"] === "number"
			? params["panorama.fov"]
			: defaults.fov;
	let resolvedDistortion =
		typeof params["panorama.distortion"] === "number"
			? params["panorama.distortion"]
			: defaults.distortion;
	if (mode === "little-planet") {
		if (allowOutOfDomainSphere) {
			[resolvedFov, resolvedDistortion] = clampSphereCamera(
				resolvedFov,
				resolvedDistortion,
			);
		}
		sphereCameraMetrics(resolvedFov, resolvedDistortion, 1);
	}
	return {
		mode,
		fov: resolvedFov,
		avmDistance:
			typeof params["panorama.avmDistance"] === "number"
				? params["panorama.avmDistance"]
				: defaults.avmDistance,
		distortion: resolvedDistortion,
		pan:
			typeof params["panorama.pan"] === "number"
				? params["panorama.pan"]
				: defaults.pan,
		tilt:
			typeof params["panorama.tilt"] === "number"
				? params["panorama.tilt"]
				: defaults.tilt,
		roll:
			typeof params["panorama.roll"] === "number"
				? params["panorama.roll"]
				: defaults.roll,
	};
}

function multiplyQuaternion(
	a: readonly number[],
	b: readonly number[],
): [number, number, number, number] {
	return [
		a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
		a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
		a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
		a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
	];
}

function conjugateQuaternion(
	q: readonly number[],
): [number, number, number, number] {
	return [q[0], -q[1], -q[2], -q[3]];
}

export function getStabilizationTargetBasis(
	sourceDevice?: string,
	calibration?: DualLensCalibration,
): [number, number, number, number] | undefined {
	if (!calibration) {
		return sourceDevice === "dji" ? [0, 0, 1, 0] : undefined;
	}
	if (
		"targetBasis" in calibration &&
		Array.isArray(calibration.targetBasis) &&
		calibration.targetBasis.length === 4
	) {
		return calibration.targetBasis as [number, number, number, number];
	}
	if (sourceDevice === "rimelynx") {
		if (
			calibration.projectionModel !== "mei" ||
			!calibration.primaryWorldToCameraQ ||
			!calibration.secondaryWorldToCameraQ
		) {
			return undefined;
		}
		// The MEI shader applies q^-1 between two FLIP_X transforms. Express
		// the old RIMV correction in the new calibration-world projection basis:
		// A = FLIP_X * R0^-1 * FLIP_X. Conjugating by FLIP_X is equivalent to
		// conjugating by the proper rotation Rx(180 deg), represented by h.
		const h: [number, number, number, number] = [0, 1, 0, 0];
		return multiplyQuaternion(
			multiplyQuaternion(
				h,
				conjugateQuaternion(calibration.primaryWorldToCameraQ),
			),
			conjugateQuaternion(h),
		);
	}
	if (sourceDevice === "dji") {
		return conjugateQuaternion(
			multiplyQuaternion([0, 0, 1, 0], calibration.secondaryToPrimaryQ),
		);
	}
	if (
		calibration.primaryWorldToCameraQ &&
		calibration.secondaryWorldToCameraQ
	) {
		return conjugateQuaternion(
			multiplyQuaternion(
				calibration.secondaryWorldToCameraQ,
				conjugateQuaternion(calibration.primaryWorldToCameraQ),
			),
		);
	}
	return undefined;
}
