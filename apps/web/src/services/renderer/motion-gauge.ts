import type { StabilizerService } from "@rimecut/api";
import type { SessionRenderResult } from "@rimecut/api/headless";
import type { MediaAsset } from "@/lib/media/types";
import {
	bodyFrdObserverQuaternion,
	stabilizationDeltaInFrd,
	resolveMotionAttitudeProps,
} from "@/lib/gauge/motion-attitude";
import {
	resolvePanoramaViewAdapter,
	resolvePanoramicMetadata,
	getStabilizationTargetBasis,
	readPanoramaFromParams,
} from "@rimecut/plugin-panorama/runtime";
import { getEffectivePanoramaCalibration } from "@rimecut/panorama-contract";
import { outputViewDirection } from "rimecut-wasm";
import type { MotionGaugeDescriptor } from "./compositor/types";

export type MotionGaugePoseSampler = NonNullable<
	StabilizerService["sampleSourcePose"]
>;
export type MotionGaugeStatuses = NonNullable<
	SessionRenderResult["motionGaugeStatuses"]
>;
type MotionGaugeStatus = MotionGaugeStatuses[string];

let hostSampler: MotionGaugePoseSampler | undefined;
export function setMotionGaugePoseSampler(next: MotionGaugePoseSampler): void {
	hostSampler = next;
}

let statuses: MotionGaugeStatuses = {};
const listeners = new Set<() => void>();

export function getMotionGaugeStatus(
	elementId: string,
): MotionGaugeStatus | undefined {
	return statuses[elementId];
}

export function subscribeMotionGaugeStatus(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function acceptMotionGaugeStatuses(values: MotionGaugeStatuses): void {
	const previous = statuses;
	statuses = values;
	if (
		Object.keys(previous).length !== Object.keys(values).length ||
		Object.entries(values).some(
			([id, next]) => !previous[id] || previous[id].reason !== next.reason,
		)
	) {
		for (const listener of listeners) listener();
	}
}

function color(hex: string): [number, number, number, number] {
	return [
		Number.parseInt(hex.slice(1, 3), 16) / 255,
		Number.parseInt(hex.slice(3, 5), 16) / 255,
		Number.parseInt(hex.slice(5, 7), 16) / 255,
		hex.length === 9 ? Number.parseInt(hex.slice(7, 9), 16) / 255 : 1,
	];
}

/** Pure-data pose resolution used by preview, workers and export; never changes source params. */
export async function resolveMotionGauge({
	mediaAsset,
	params,
	sourceTimeUs,
	props,
	strict,
	relative,
	sampler = hostSampler,
	observe,
}: {
	mediaAsset: MediaAsset;
	params: Record<string, unknown>;
	sourceTimeUs: number;
	props?: Record<string, string | number | boolean>;
	strict: boolean;
	relative: boolean;
	sampler?: MotionGaugePoseSampler;
	observe(status: MotionGaugeStatus): void;
}): Promise<MotionGaugeDescriptor | null> {
	if (!sampler) {
		observe({ reason: "service-unavailable" });
		return null;
	}
	if (relative && params["gyro.enabled"] !== true) {
		observe({ reason: "stabilization-disabled", sourceTimeUs });
		if (strict)
			throw new Error(
				"Relative motion gauge requires an active stabilization correction",
			);
		return null;
	}
	try {
		const sample = await sampler(
			mediaAsset.id,
			{ ...mediaAsset },
			params,
			sourceTimeUs,
		);
		if (!sample) {
			observe({ reason: "no-data", sourceTimeUs });
			return null;
		}
		if (!sample.sourceFrame) {
			if (strict)
				throw new Error("Motion gauge source orientation frame is unknown");
			observe({ reason: "unknown-frame", sourceTimeUs });
			return null;
		}
		let orientation: [number, number, number, number];
		if (relative) {
			if (!sample.correction) {
				observe({ reason: "missing-correction", sourceTimeUs });
				if (strict)
					throw new Error(
						"Relative motion gauge requires an active stabilization correction",
					);
				return null;
			}
			const delta = stabilizationDeltaInFrd(
				sample.correction,
				sample.sourceFrame,
			);
			if (!delta) {
				observe({ reason: "failed", sourceTimeUs });
				if (strict)
					throw new Error("Stabilization correction is not a valid quaternion");
				return null;
			}
			orientation = delta;
		} else {
			orientation = [...sample.orientation];
		}
		const settings = resolveMotionAttitudeProps(props);
		const yaw = (settings.observerYaw * Math.PI) / 360;
		const pitch = (settings.observerPitch * Math.PI) / 360;
		const observerQuaternion = bodyFrdObserverQuaternion(yaw, pitch);
		let outputDirection: [number, number, number] | undefined;
		const panoramic = resolvePanoramicMetadata(mediaAsset);
		if (!relative && settings.showOutputDirection && panoramic) {
			const viewBasis = getStabilizationTargetBasis(
				panoramic.sourceDevice,
				getEffectivePanoramaCalibration(mediaAsset),
			);
			const camera = readPanoramaFromParams({
				params,
				isPanoramic: true,
				allowOutOfDomainSphere: true,
			});
			const v = outputViewDirection({
				pose: {
					pan: camera?.pan ?? 0,
					tilt: camera?.tilt ?? 0,
					roll: camera?.roll ?? 0,
				},
				adapter: resolvePanoramaViewAdapter(mediaAsset),
				sourceOrientation: sample.orientation,
				correction: sample.correction,
				viewBasis,
				camera:
					camera?.mode === "avm"
						? {
								erp: false,
								avm: true,
								avmDistance: camera.avmDistance,
								fov: camera.fov,
								distortion: camera.distortion,
								aspect: 1,
							}
						: undefined,
			});
			outputDirection = [v[0], v[1], v[2]];
		}
		observe({ reason: null, sourceTimeUs });
		return {
			orientation,
			sourceFrame: relative
				? { referenceToNed: [1, 0, 0, 0], bodyFromFrd: [1, 0, 0, 0] }
				: sample.sourceFrame,
			observerQuaternion,
			zoom: settings.observerZoom,
			showAxes: [settings.showX, settings.showY, settings.showZ],
			axisColors: [
				color(settings.axisXColor),
				color(settings.axisYColor),
				color(settings.axisZColor),
			],
			showLabels: settings.showLabels,
			centerShape: settings.centerShape,
			outputDirection,
			size: 512,
		};
	} catch (error) {
		observe({ reason: "failed", sourceTimeUs });
		if (strict) throw error;
		console.warn("Motion gauge pose unavailable", error);
		return null;
	}
}
