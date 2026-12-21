import type { VideoElement } from "@/lib/timeline";
import {
	PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID,
	PANORAMA_SPHERE_SOURCE_PREFIX,
} from "@rimecut/panorama-contract";
import type { EffectPass } from "@/lib/effects/types";
import type { MediaAsset } from "@/lib/media/types";
import {
	PANORAMA_SPHERE_ERP_SIZE,
	resolvePanoramaViewAdapter,
} from "@rimecut/plugin-panorama/runtime";
import {
	computeGlobeViewRotation,
	quaternionFromGlobeViewRotation,
} from "./globe-math";
import type { FrameDescriptor, LayerDescriptor } from "./compositor/types";
import { resolvePanoramaCameraView } from "./panorama-camera-view";

export const PANORAMA_SPHERE_INSPECTOR = { distance: 3, verticalFov: 45 };
export const PANORAMA_SPHERE_MAX_BITMAP_EDGE = 192;

export type PanoramaSphereTarget = {
	trackId: string;
	elementId: string;
	mediaId: string;
	namespace: string;
};
type SphereFootprintOverride = Partial<
	Record<"pan" | "tilt" | "roll" | "fov" | "distortion", number>
>;
export type PreparedPanoramaSphere = {
	source: LayerDescriptor;
	element: VideoElement;
	mediaAsset: MediaAsset;
	localTime: number;
	aspect: number;
	time: number;
	previewOverride?: SphereFootprintOverride;
	sourceKey: string;
	sourceTap?: string;
	/** Preview pass that publishes the selected clip's private ERP tap. */
	privateTapPass?: EffectPass;
};

function withoutCapture(pass: EffectPass): EffectPass {
	const { captureId: _id, captureOnly: _only, ...projection } = pass;
	return projection;
}

/** Read the selected occurrence before its ordinary preview passes reach the GPU. */
export function readPreparedPanoramaSphere({
	frame,
	textureId,
	element,
	asset,
	localTime,
	sourcePtsUs,
	namespace,
	previewOverride,
}: {
	frame: FrameDescriptor;
	textureId: string;
	element: VideoElement;
	asset: MediaAsset;
	localTime: number;
	sourcePtsUs: number;
	namespace: string;
	previewOverride?: SphereFootprintOverride;
}): PreparedPanoramaSphere | undefined {
	let source: LayerDescriptor | undefined;
	let previewLayer: LayerDescriptor | undefined;
	let rearPts = "";
	let tapLayer: LayerDescriptor | undefined;
	let tapPass: EffectPass | undefined;
	let taps = 0;
	for (const item of frame.items) {
		if (item.type === "sceneEffect") continue;
		for (const layer of item.type === "layer"
			? [item]
			: [item.layerA, item.layerB]) {
			const ordinary: EffectPass[] = [];
			const neutral: EffectPass[] = [];
			for (const pass of layer.preTransformPasses ?? []) {
				if (
					pass.captureOnly &&
					pass.captureId?.startsWith(PANORAMA_SPHERE_SOURCE_PREFIX)
				) {
					neutral.push(withoutCapture(pass));
					rearPts = pass.captureId.slice(PANORAMA_SPHERE_SOURCE_PREFIX.length);
					continue;
				}
				if (pass.captureId === PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID) {
					taps++;
					tapLayer = layer;
					tapPass = pass;
				}
				ordinary.push(pass);
			}
			if (neutral.length === 0) continue;
			layer.preTransformPasses = ordinary;
			if (layer.textureId !== textureId) continue;
			previewLayer = layer;
			source = {
				type: "layer",
				textureId,
				opacity: 1,
				blendMode: "normal",
				effectPassGroups: [],
				masks: [],
				preTransformPasses: neutral,
				transform: {
					centerX: PANORAMA_SPHERE_ERP_SIZE.width / 2,
					centerY: PANORAMA_SPHERE_ERP_SIZE.height / 2,
					...PANORAMA_SPHERE_ERP_SIZE,
					rotationDegrees: 0,
					flipX: false,
					flipY: false,
				},
			};
		}
	}
	if (!source) return undefined;
	const passes = source.preTransformPasses;
	const projection = JSON.stringify(passes);
	let sourceTap =
		taps === 1 &&
		tapLayer?.textureId === textureId &&
		tapPass &&
		JSON.stringify([withoutCapture(tapPass)]) === projection
			? tapPass.namespace && tapPass.namespace !== "default"
				? `${tapPass.namespace}/${PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID}`
				: PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID
			: undefined;
	const mainPasses = previewLayer?.preTransformPasses;
	let privateTapPass: EffectPass | undefined;
	if (
		!sourceTap &&
		mainPasses?.length === 1 &&
		!mainPasses[0].captureId &&
		!mainPasses[0].namespace &&
		JSON.stringify([withoutCapture(mainPasses[0])]) === projection
	) {
		const captureId = "erp";
		privateTapPass = { ...mainPasses[0], captureId, namespace };
		mainPasses[0] = privateTapPass;
		sourceTap = `${namespace}/${captureId}`;
	}
	return {
		source,
		element,
		mediaAsset: asset,
		localTime,
		previewOverride,
		sourceTap,
		privateTapPass,
		aspect: frame.width / frame.height,
		time: frame.time,
		sourceKey: JSON.stringify([
			asset.id,
			element.id,
			frame.width,
			frame.height,
			sourcePtsUs,
			rearPts,
			passes,
		]),
	};
}

export function getPanoramaSphereSize(
	canvas: Pick<HTMLCanvasElement, "clientWidth" | "clientHeight">,
	dpr: number,
) {
	const width = canvas.clientWidth;
	const height = canvas.clientHeight;
	if (!(width > 0 && height > 0)) return null;
	const ratio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
	const scale = Math.min(
		ratio,
		PANORAMA_SPHERE_MAX_BITMAP_EDGE / width,
		PANORAMA_SPHERE_MAX_BITMAP_EDGE / height,
	);
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
	};
}

/** The canonical ERP and output-camera footprint deliberately have separate poses. */
export function buildPanoramaSphereFrame({
	source,
	element,
	mediaAsset,
	localTime,
	aspect,
	width,
	height,
	time,
	previewOverride,
	sourceKey,
	sourceTap,
	namespace,
}: {
	source: LayerDescriptor;
	element: VideoElement;
	mediaAsset: MediaAsset;
	localTime: number;
	aspect: number;
	width: number;
	height: number;
	time: number;
	previewOverride?: SphereFootprintOverride | null;
	sourceKey: string;
	sourceTap?: string;
	namespace?: string;
}): { frame: FrameDescriptor; fov: number } {
	const { camera, pose } = resolvePanoramaCameraView(
		element,
		localTime,
		aspect,
		previewOverride,
	);
	const viewRotation = computeGlobeViewRotation({
		pose,
		adapter: resolvePanoramaViewAdapter(mediaAsset),
	});
	const observerQuaternion = quaternionFromGlobeViewRotation(viewRotation);
	const frame: FrameDescriptor = {
		width,
		height,
		time,
		clear: { color: [0, 0, 0, 0] },
		items: [
			{
				type: "layer",
				textureId: source.textureId,
				transform: {
					centerX: width / 2,
					centerY: height / 2,
					width,
					height,
					rotationDegrees: 0,
					flipX: false,
					flipY: false,
				},
				opacity: 1,
				blendMode: "normal",
				effectPassGroups: [],
				masks: [],
				globe: {
					source,
					sourceKey,
					sourceTap,
					sourceScope: namespace,
					observerQuaternion,
					viewRotation,
					fov: camera.fov,
					distortion: camera.distortion,
					aspect,
					zoom: 1,
					avm: camera.avm,
					avmEyeZ: -camera.avmDistance,
					inspector: {
						...PANORAMA_SPHERE_INSPECTOR,
						width,
						height,
						fullCoverage: camera.erp,
					},
				},
			},
		],
	};
	return { frame, fov: camera.fov };
}
