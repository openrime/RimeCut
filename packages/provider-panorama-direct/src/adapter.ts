/**
 * `org.rimecut.panorama-direct` — Phase 0 default implementation of
 * `compute.panorama.stitch/v1` (docs/rimecut-refactor.md §5.1, §6.2,
 * §14.1.3). Thin facade over `panorama-direct-shader` that emits one
 * pre-transform stitch pass per frame with opaque uniform + calibration
 * buffers plus the WGSL shader registration.
 */
import type {
	PanoramaCalibration,
	PanoramaCalibrationInput,
	PanoramaProjectionRequest,
	PanoramaRenderFrameContext,
	PanoramaRenderFrameResult,
	PanoramaShaderRegistration,
	PanoramaStitchPass,
	PanoramaStitchProvider,
} from "@rimecut/panorama-contract";
import {
	getCalibration,
	PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID,
	PANORAMA_OUTPUT_CAMERA_CONTRACT,
} from "@rimecut/panorama-contract";
import type { DirectProjectionCalibration } from "./panorama-direct-shader";
import {
	PANORAMA_DIRECT_SHADER_ID,
	PANORAMA_DIRECT_WGSL_SOURCE,
	packDirectCalibration,
	packDirectParams,
} from "./panorama-direct-shader";

export const DIRECT_PANORAMA_PROVIDER_ID = "org.rimecut.panorama-direct";

const CALIBRATION_KIND_TO_MODEL: Record<
	PanoramaCalibration["kind"],
	DirectProjectionCalibration["model"]
> = {
	equirectangular: "equirectangular",
	equidistant: "equidistant",
	mei: "mei",
	"double-sphere": "double-sphere",
};

/**
 * Direct's per-frame packer wants the full `DirectProjectionCalibration`
 * union to select the right shader path. Phase 0 keeps the union in
 * `panorama-direct-shader.ts`; the seam bridges by looking at
 * `PanoramaCalibration.kind` and passing the packed buffer through the
 * `packed` field (Direct already fully serialises calibration into a
 * 102-f32 storage buffer via `packDirectCalibration`, so consumers just
 * plumb `packed` through to `PanoramaStitchPass.packedCalibration`).
 */
export const directPanoramaStitchProvider: PanoramaStitchProvider = {
	outputCameraContract: PANORAMA_OUTPUT_CAMERA_CONTRACT,
	id: DIRECT_PANORAMA_PROVIDER_ID,
	label: "provider.panorama-direct.stitch_mode.direct",
	stitchModes: ["direct"],
	stitchModeLabels: {
		direct: "provider.panorama-direct.stitch_mode.direct",
	},
	// Stateless projection passes: every host composes them in place, so the
	// Worker surface can run this provider without a main-thread round trip.
	renderPlacement: { realms: ["worker", "main"] },
	createCalibration(input: PanoramaCalibrationInput): PanoramaCalibration {
		const dualLens = input.dualLens;
		if (!dualLens) {
			if (input.sourceDevice) {
				const fallback = getCalibration(input.sourceDevice);
				return toDirectPanoramaCalibration({
					model: fallback.projectionModel,
					value: fallback,
				});
			}
			return toDirectPanoramaCalibration({ model: "equirectangular" });
		}
		return toDirectPanoramaCalibration(
			dualLens.projectionModel === "double-sphere"
				? { model: "double-sphere", value: dualLens }
				: {
						model: dualLens.projectionModel === "mei" ? "mei" : "equidistant",
						value: getCalibration(input.sourceDevice, dualLens),
						sourceDevice: input.sourceDevice,
						source: dualLens,
					},
		);
	},
	registerShaders(): readonly PanoramaShaderRegistration[] {
		return [
			{
				id: PANORAMA_DIRECT_SHADER_ID,
				wgslSource: PANORAMA_DIRECT_WGSL_SOURCE,
				withSecondary: true,
				requiresStorage: true,
			},
		];
	},
	buildStitchPasses(
		projection: PanoramaProjectionRequest,
		calibration: PanoramaCalibration,
	): readonly PanoramaStitchPass[] {
		if (!(calibration.kind in CALIBRATION_KIND_TO_MODEL)) {
			throw new Error(
				`[${DIRECT_PANORAMA_PROVIDER_ID}] unknown calibration kind: ${calibration.kind}`,
			);
		}
		const packedParams = packDirectParams({
			calibration: calibration.packed,
			desc: {
				mode: projection.mode,
				fov: projection.fov,
				distortion: projection.distortion,
				pan: projection.pan,
				tilt: projection.tilt,
				roll: projection.roll,
				avmDistance: projection.avmDistance,
			},
			stabQuat: projection.stabilizationQuaternion
				? [...projection.stabilizationQuaternion]
				: undefined,
			rsCorrections: projection.rollingShutterCorrections
				? [...projection.rollingShutterCorrections]
				: undefined,
			rsAxis: projection.rollingShutterAxis,
			rsOffset: projection.rollingShutterOffset,
		});
		return [
			{
				shader: PANORAMA_DIRECT_SHADER_ID,
				packedParams,
				packedCalibration: calibration.packed,
			},
		];
	},
	buildRenderFrame(ctx: PanoramaRenderFrameContext): PanoramaRenderFrameResult {
		if (ctx.needsStitch && !ctx.hasSecondaryFrame) {
			return { passes: [] };
		}
		const rs = ctx.rollingShutter;
		const rsAxis = rs?.axis;
		const packedCalibration = rs
			? [...ctx.calibration.packed, ...rs.corrections]
			: ctx.calibration.packed;
		const sharedPacking = {
			calibration: ctx.calibration.packed,
			stabQuat: ctx.stabilizationQuaternion,
			rsCorrections: rs ? [...rs.corrections] : undefined,
			rsAxis,
			rsOffset: ctx.calibration.packed.length,
		};
		const packedParams = packDirectParams({
			desc: {
				mode: ctx.projection.mode,
				fov: ctx.projection.fov,
				distortion: ctx.projection.distortion,
				pan: ctx.projection.pan,
				tilt: ctx.projection.tilt,
				roll: ctx.projection.roll,
				avmDistance: ctx.projection.avmDistance,
			},
			...sharedPacking,
		});
		const commonPass = {
			shader: PANORAMA_DIRECT_SHADER_ID,
			packedCalibration,
			auxTextureId: ctx.auxTextureId,
			auxTextureSource: ctx.auxTextureSource,
			auxTextureWidth: ctx.auxTextureWidth,
			auxTextureHeight: ctx.auxTextureHeight,
		};
		if (!ctx.outputTapRequested)
			return { passes: [{ ...commonPass, packedParams }] };
		if (ctx.projection.mode === "erp") {
			return {
				passes: [
					{
						...commonPass,
						packedParams,
						captureId: PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID,
					},
				],
			};
		}
		const captureParams = packDirectParams({
			desc: {
				mode: "erp",
				fov: 360,
				distortion: 0,
				pan: 0,
				tilt: 0,
				roll: 0,
			},
			...sharedPacking,
		});
		return {
			passes: [
				{
					...commonPass,
					packedParams: captureParams,
					captureId: PANORAMA_INTERMEDIATE_ERP_OUTPUT_TAP_ID,
					captureOnly: true,
				},
				{
					...commonPass,
					packedParams,
				},
			],
		};
	},
};

/**
 * Helper for callers that already have a `DirectProjectionCalibration`
 * (the internal calibration union). Reuses `packDirectCalibration` to
 * produce the `packed` array that `PanoramaCalibration` carries.
 */
export function toDirectPanoramaCalibration(
	calibration: DirectProjectionCalibration,
): PanoramaCalibration {
	return {
		kind: calibration.model,
		packed: packDirectCalibration(calibration),
	};
}
