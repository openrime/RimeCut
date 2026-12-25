import type { StabilizerService } from "@rimecut/api";
import { getEffectivePanoramaCalibration } from "@rimecut/panorama-contract";
import { outputCameraCoverage, outputViewDirection } from "rimecut-wasm";
import { resolvePanoramaViewAdapter } from "./view-adapter";
import {
	clampPanoramaProjection,
	getStabilizationTargetBasis,
	readPanoramaFromParams,
} from "./scene";
import { resolvePanoramicMetadata } from "./detection";

export interface PanoramaOutputDirection {
	headingRad: number | null;
	originHeadingRad: number | null;
	fovDeg: number;
	projection: "erp" | "little-planet" | "avm";
	sourceTimeUs: number;
}

/** Evaluate the output centre in the same gyro reference as the rendered view. */
export function getPanoramaOutputDirection({
	params,
	aspect,
	mediaAsset,
	sourceTimeUs,
	stabilizer,
	referenceSourceTimeUs = 0,
}: {
	params: Record<string, unknown>;
	aspect: number;
	mediaAsset: Record<string, unknown>;
	sourceTimeUs: number;
	stabilizer: StabilizerService;
	referenceSourceTimeUs?: number;
}): PanoramaOutputDirection | null {
	const adapter = resolvePanoramaViewAdapter(mediaAsset);
	const rawDesc = readPanoramaFromParams({
		params,
		isPanoramic: true,
		allowOutOfDomainSphere: true,
	});
	const desc = rawDesc ? clampPanoramaProjection(rawDesc) : undefined;
	if (!adapter || !desc || typeof mediaAsset.id !== "string") return null;
	const gyro = mediaAsset.gyro as { frameReadoutTime?: number } | undefined;
	const sourceDevice = resolvePanoramicMetadata(mediaAsset)?.sourceDevice;
	const viewBasis = getStabilizationTargetBasis(
		sourceDevice,
		getEffectivePanoramaCalibration(mediaAsset),
	);
	const readoutTimeMs =
		typeof params["gyro.frameReadoutTime"] === "number" &&
		params["gyro.frameReadoutTime"] >= 0
			? params["gyro.frameReadoutTime"]
			: (gyro?.frameReadoutTime ?? 0);
	const options = {
		readoutTimeMs,
		sourceDevice,
		mode: params["gyro.mode"] as
			| "offline"
			| "online"
			| "semi-online"
			| undefined,
	};
	const source = stabilizer.getSourceOrientation?.(
		mediaAsset.id,
		sourceTimeUs,
		options,
	);
	const origin = stabilizer.getSourceOrientation?.(
		mediaAsset.id,
		referenceSourceTimeUs,
		options,
	);
	if (!source) return null;
	// Corrections returned without targetBasis remain in the engine reference.
	const correction =
		params["gyro.enabled"] === true
			? stabilizer.getCorrection(mediaAsset.id, sourceTimeUs, {
					readoutTimeMs,
					mode: options.mode,
				})
			: undefined;
	if (params["gyro.enabled"] === true && !correction) return null;
	const vector = outputViewDirection({
		pose: desc,
		adapter,
		sourceOrientation: source,
		correction,
		viewBasis,
		camera:
			desc.mode === "avm"
				? {
						erp: false,
						avm: true,
						avmDistance: desc.avmDistance,
						fov: desc.fov,
						distortion: desc.distortion,
						aspect: 1,
					}
				: undefined,
	});
	const originVector = origin
		? outputViewDirection({
				pose: { pan: 0, tilt: 0, roll: 0 },
				adapter: { panDirection: 1 },
				sourceOrientation: origin,
			})
		: null;
	return {
		headingRad:
			Math.hypot(vector[0], vector[1]) < 1e-6
				? null
				: Math.atan2(vector[0], vector[1]),
		originHeadingRad:
			originVector && Math.hypot(originVector[0], originVector[1]) >= 1e-6
				? Math.atan2(originVector[0], originVector[1])
				: null,
		fovDeg: outputCameraCoverage({
			erp: desc.mode === "erp",
			avm: desc.mode === "avm",
			fov: desc.fov,
			distortion: desc.distortion,
			aspect,
		})[0],
		projection: desc.mode,
		sourceTimeUs,
	};
}
