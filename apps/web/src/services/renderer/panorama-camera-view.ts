import {
	clampPanoramaProjection,
	readPanoramaFromParams,
} from "@rimecut/plugin-panorama/runtime";
import type { VideoElement } from "@/lib/timeline";
import type { PanoramaPreviewOverride } from "@/core/managers/timeline-manager";
import {
	resolveMovementDiscreteParam,
	resolveMovementParam,
} from "@/lib/movement/evaluator";

export function resolvePanoramaCameraView(
	element: VideoElement,
	localTime: number,
	aspect: number,
	override?: PanoramaPreviewOverride | null,
) {
	const defaults = readPanoramaFromParams({
		params: element.params,
		isPanoramic: true,
		allowOutOfDomainSphere: true,
	});
	const resolve = (
		axis: keyof PanoramaPreviewOverride | "avmDistance",
		fallback: number,
	) =>
		(axis === "avmDistance" ? undefined : override?.[axis]) ??
		resolveMovementParam({
			movements: element.movements,
			animations: element.animations,
			propertyPath: `panorama.${axis}`,
			localTime,
			fallbackValue: defaults?.[axis] ?? fallback,
		});
	const mode = resolveMovementDiscreteParam({
		movements: element.movements,
		propertyPath: "panorama.mode",
		localTime,
		fallbackValue: defaults?.mode ?? "erp",
	});
	if (mode !== "erp" && mode !== "little-planet" && mode !== "avm")
		throw new Error("Unsupported panorama output camera");
	const clampedLens = clampPanoramaProjection({
		mode,
		fov: mode === "erp" ? 360 : resolve("fov", 60),
		distortion: resolve("distortion", 0),
		avmDistance: resolve("avmDistance", 4),
	});
	return {
		camera: {
			erp: mode === "erp",
			avm: mode === "avm",
			fov: clampedLens.fov,
			distortion: clampedLens.distortion,
			avmDistance: clampedLens.avmDistance ?? 4,
			aspect,
		},
		pose: {
			pan: resolve("pan", 0),
			tilt: resolve("tilt", 0),
			roll: resolve("roll", 0),
		},
	};
}
