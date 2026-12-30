/**
 * Worker-side panorama contribution for the shared scene-frame pipeline.
 *
 * The Worker resolves the stitch provider by mode (never by a hard-coded
 * `direct` import) and drives the provider's async prepare phase through the
 * same injection points the main thread uses:
 *
 *   decode → prepare (capture passes + readbacks + solve) → evaluate → render
 *
 * Providers come from `worker-panorama-provider.ts`; a provider whose runtime
 * is unavailable in this realm never reaches this module.
 */
import type { RenderPrepareContext } from "@rimecut/api";
import type { DecodedFrame, RenderFrameContext } from "@rimecut/api/plugin";
import type {
	PanoramaRenderFrameContext,
	PanoramaRenderPass,
} from "@rimecut/panorama-contract";
import {
	getEffectivePanoramaCalibration,
	needsFrameCenterCorrections,
	readPanoramaStitchSettings,
} from "@rimecut/panorama-contract";
import type { EffectPass } from "@/lib/effects/types";
import {
	directPanoramaStitchProvider,
	PANORAMA_DIRECT_SHADER_ID,
} from "@rimecut/provider-panorama-direct";
import {
	buildPanoramaSphereSource,
	clampPanoramaProjection,
	getStabilizationTargetBasis,
	readPanoramaFromParams,
	resolvePanoramicMetadata,
} from "@rimecut/plugin-panorama/runtime";
import type {
	WorkerPanoramaModeEntry,
	WorkerPanoramaProviders,
} from "./worker-panorama-provider";

export interface WorkerPanoramaRuntime {
	supportsGpuPrograms?(): boolean;
	getNextPair?(
		mediaId: string,
		instanceKey: string,
		frontPtsUs: number,
	): { front: VideoFrame; rear: VideoFrame } | undefined;
	getRearFrame(
		mediaId: string,
		timeSeconds: number,
		instanceKey?: string,
	): DecodedFrame | null;
	getStabilizationCorrection?(
		assetId: string,
		timestampUs: number,
		options: {
			readoutTimeMs: number;
			sourceDevice?: string;
			targetBasis?: readonly [number, number, number, number];
			mode?: "offline" | "online" | "semi-online";
			online?: boolean;
		},
	): [number, number, number, number] | undefined;
	getRollingShutterCorrections?(
		assetId: string,
		timestampUs: number,
		options: {
			readoutTimeMs: number;
			sourceDevice?: string;
			targetBasis?: readonly [number, number, number, number];
			mode?: "offline" | "online" | "semi-online";
			online?: boolean;
			direction: number;
			sampleCount: number;
			target?: "smoothed" | "frame-center";
		},
	): number[] | undefined;
}

interface FrameInput {
	sourceFrame?: DecodedFrame | null;
	localTime: number;
	elementLocalTime: number;
	instanceKey: string;
	/** Decoder owner of the host's front sample; see `sourceInstanceKey`. */
	sourceInstanceKey: string;
	sourceTextureId: string;
	sourcePtsUs: number;
	sourceWidth: number;
	sourceHeight: number;
	surfaceId?: string;
}

interface BuiltFrame {
	readonly frame: PanoramaRenderFrameContext;
	readonly mode: string;
	readonly entry: WorkerPanoramaModeEntry;
	/** The exact rear sample this frame solved on (prepare uploads it). */
	readonly rear: DecodedFrame | null;
}

/** One diagnostic per unserved mode; the render loop repeats every frame. */
const reportedMissingModes = new Set<string>();

const READOUT_DIRECTION_CODE: Record<string, number> = {
	"top-to-bottom": 0,
	"bottom-to-top": 1,
	"left-to-right": 2,
	"right-to-left": 3,
};

function resolveWorkerMode(
	ctx: RenderFrameContext,
	providers?: WorkerPanoramaProviders,
): PanoramaModeLookup {
	const stored =
		ctx.params["panorama.stitchMode"] ??
		(typeof ctx.panoramaRenderTypeOverride === "string"
			? ctx.panoramaRenderTypeOverride
			: undefined);
	const mode =
		typeof stored === "string" && stored.length > 0 ? stored : "direct";
	const direct = providers?.modes.get("direct");
	if (!providers) {
		return {
			mode,
			entry: { provider: directPanoramaStitchProvider, runtime: null },
		};
	}
	const entry = providers.modes.get(mode) ?? direct;
	if (!entry) {
		return {
			mode: "direct",
			entry: { provider: directPanoramaStitchProvider, runtime: null },
		};
	}
	if (!providers.modes.has(mode) && !reportedMissingModes.has(mode)) {
		// The main thread placed this scene here because the provider declares
		// Worker support, but its runtime did not come up in this realm. Fail
		// visible rather than rendering the base projection silently — once per
		// mode, not once per frame.
		reportedMissingModes.add(mode);
		console.warn(
			`[panorama] Worker has no provider for stitch mode "${mode}"; rendering the base projection`,
		);
	}
	return { mode: providers.modes.has(mode) ? mode : "direct", entry };
}

interface PanoramaModeLookup {
	readonly mode: string;
	readonly entry: WorkerPanoramaModeEntry;
}

/** Build the provider-facing frame context for one element occurrence. */
export function buildWorkerPanoramaFrame({
	ctx,
	runtime,
	providers,
	input,
	rearOverride,
}: {
	ctx: RenderFrameContext;
	runtime: WorkerPanoramaRuntime;
	providers?: WorkerPanoramaProviders;
	input: FrameInput;
	rearOverride?: DecodedFrame;
}): BuiltFrame | null {
	const panoramic = resolvePanoramicMetadata(ctx.mediaAsset);
	if (!panoramic) return null;
	const descriptor = readPanoramaFromParams({
		params: ctx.params,
		isPanoramic: true,
		allowOutOfDomainSphere: true,
	});
	if (!descriptor) return null;
	const lookup = resolveWorkerMode(ctx, providers);
	const provider = lookup.entry.provider;
	const mediaId =
		typeof ctx.mediaAsset.id === "string" ? ctx.mediaAsset.id : undefined;
	const gyro = ctx.mediaAsset.gyro as
		| {
				hasImu?: boolean;
				hasQuaternions?: boolean;
				hasCurrentOrientations?: boolean;
				hasDeviceStabilization?: boolean;
				frameReadoutTime?: number;
				frameReadoutDirection?: string;
		  }
		| undefined;
	const calibration = provider.createCalibration({
		sourceDevice: panoramic.sourceDevice,
		// A committed project result overrides immutable source telemetry.
		dualLens: getEffectivePanoramaCalibration(ctx.mediaAsset),
	});
	const stabilizationEnabled =
		ctx.params["gyro.enabled"] === true &&
		mediaId !== undefined &&
		(gyro?.hasImu === true ||
			gyro?.hasQuaternions === true ||
			gyro?.hasCurrentOrientations === true ||
			gyro?.hasDeviceStabilization === true);
	const targetBasis = getStabilizationTargetBasis(
		panoramic.sourceDevice,
		getEffectivePanoramaCalibration(ctx.mediaAsset),
	);
	const configuredReadoutTime = ctx.params["gyro.frameReadoutTime"];
	const readoutTimeMs =
		typeof configuredReadoutTime === "number" && configuredReadoutTime >= 0
			? configuredReadoutTime
			: (gyro?.frameReadoutTime ?? 0);
	const directionName =
		ctx.params["gyro.frameReadoutDirection"] === "auto" ||
		!ctx.params["gyro.frameReadoutDirection"]
			? (gyro?.frameReadoutDirection ?? "top-to-bottom")
			: String(ctx.params["gyro.frameReadoutDirection"]);
	const directionCode = READOUT_DIRECTION_CODE[directionName] ?? 0;
	const causalStabilization =
		panoramic.sourceDevice === "rimelynx" &&
		(ctx.params["gyro.mode"] === "online" ||
			ctx.params["gyro.mode"] === "semi-online");
	const stabilizationMode: "offline" | "online" | "semi-online" =
		causalStabilization
			? (ctx.params["gyro.mode"] as "online" | "semi-online")
			: "offline";

	const sampleTimeSeconds = Number.isFinite(input.sourcePtsUs)
		? input.sourcePtsUs / 1_000_000
		: input.localTime / 120_000;
	const rear =
		rearOverride ??
		(!panoramic.needsStitching
			? null
			: input.sourceFrame === null
				? null
				: input.sourceFrame?.pairedRear !== undefined
					? input.sourceFrame.pairedRear
					: mediaId
						? runtime.getRearFrame(
								mediaId,
								sampleTimeSeconds,
								input.sourceInstanceKey,
							)
						: null);
	const timestampUs = Math.round(
		Number.isFinite(input.sourcePtsUs)
			? input.sourcePtsUs
			: (input.localTime / 120_000) * 1_000_000,
	);
	const rawQuaternion =
		stabilizationEnabled && mediaId
			? runtime.getStabilizationCorrection?.(mediaId, timestampUs, {
					readoutTimeMs,
					sourceDevice: panoramic.sourceDevice,
					targetBasis,
					mode: stabilizationMode,
					online: causalStabilization,
				})
			: undefined;
	const stabilizationQuaternion:
		| readonly [number, number, number, number]
		| undefined =
		Array.isArray(rawQuaternion) && rawQuaternion.length === 4
			? [
					Number(rawQuaternion[0]),
					Number(rawQuaternion[1]),
					Number(rawQuaternion[2]),
					Number(rawQuaternion[3]),
				]
			: undefined;
	const rollingShutterCorrections =
		stabilizationQuaternion &&
		ctx.params["gyro.rollingShutterEnabled"] === true &&
		readoutTimeMs > 0 &&
		mediaId
			? runtime.getRollingShutterCorrections?.(mediaId, timestampUs, {
					readoutTimeMs,
					sourceDevice: panoramic.sourceDevice,
					targetBasis,
					direction: directionCode,
					sampleCount: 128,
					mode: stabilizationMode,
					online: causalStabilization,
				})
			: undefined;
	const frameCenterCorrections =
		needsFrameCenterCorrections(lookup.mode) &&
		rollingShutterCorrections &&
		mediaId
			? runtime.getRollingShutterCorrections?.(mediaId, timestampUs, {
					readoutTimeMs,
					sourceDevice: panoramic.sourceDevice,
					targetBasis,
					direction: directionCode,
					sampleCount: 128,
					target: "frame-center",
					mode: stabilizationMode,
					online: causalStabilization,
				})
			: undefined;

	const rawMode = ctx.resolveDiscreteParam
		? ctx.resolveDiscreteParam(
				"panorama.mode",
				input.elementLocalTime,
				descriptor.mode,
			)
		: descriptor.mode;
	if (rawMode !== "little-planet" && rawMode !== "erp" && rawMode !== "avm") {
		throw new Error(`Unsupported panorama projection: ${String(rawMode)}`);
	}
	const rollingShutter = rollingShutterCorrections
		? {
				corrections: rollingShutterCorrections,
				axis: (directionCode >= 2 ? 1 : 0) as 0 | 1,
				direction: directionCode,
				readoutTimeMs,
				frameCenterCorrections,
			}
		: undefined;
	const evaluatedProjection = clampPanoramaProjection({
		mode: rawMode,
		fov: ctx.resolveParam(
			"panorama.fov",
			input.elementLocalTime,
			descriptor.fov,
		),
		avmDistance: ctx.resolveParam(
			"panorama.avmDistance",
			input.elementLocalTime,
			descriptor.avmDistance,
		),
		distortion: ctx.resolveParam(
			"panorama.distortion",
			input.elementLocalTime,
			descriptor.distortion,
		),
		pan: ctx.resolveParam(
			"panorama.pan",
			input.elementLocalTime,
			descriptor.pan,
		),
		tilt: ctx.resolveParam(
			"panorama.tilt",
			input.elementLocalTime,
			descriptor.tilt,
		),
		roll: ctx.resolveParam(
			"panorama.roll",
			input.elementLocalTime,
			descriptor.roll,
		),
	});
	return {
		mode: lookup.mode,
		entry: lookup.entry,
		rear,
		frame: {
			...input,
			previewSessionId: ctx.previewSessionId,
			outputWidth: ctx.outputWidth,
			outputHeight: ctx.outputHeight,
			auxTextureId: rear
				? `pano-rear:${input.sourceTextureId || mediaId}`
				: undefined,
			auxTextureSource: rear ?? undefined,
			auxTextureWidth: rear?.width,
			auxTextureHeight: rear?.height,
			rearPtsUs: rear ? Math.round(rear.timestamp * 1_000_000) : undefined,
			projection: {
				...evaluatedProjection,
				stabilizationQuaternion,
				rollingShutterCorrections,
				rollingShutterAxis: rollingShutter?.axis,
				rollingShutterOffset: rollingShutterCorrections
					? calibration.packed.length
					: undefined,
			},
			requestedStitchMode: lookup.mode,
			calibration,
			stabilizationQuaternion,
			rollingShutter,
			needsStitch: panoramic.needsStitching === true,
			hasSecondaryFrame: rear !== null,
			debugStitchOnly: false,
			outputTapRequested: ctx.panoramaOutputTapRequested,
			...readPanoramaStitchSettings(ctx.params, lookup.mode),
		},
	};
}

/**
 * Map provider passes to the Worker compositor's effect-pass shape. Every
 * program field is forwarded verbatim; only the calibration payload changes
 * shape for the host.
 */
export function panoramaPassesToEffectPasses(
	passes: readonly PanoramaRenderPass[],
): EffectPass[] {
	// `PanoramaProgramPassFields` mirrors the compositor's `EffectPass` field for
	// field; only `readonly` modifiers differ. The payloads are handed across
	// unchanged so a provider pass can never be silently dropped by this seam.
	return passes.map((pass) => {
		const { packedCalibration, ...program } = pass;
		return {
			...program,
			packedParams: [...pass.packedParams],
			uniforms: {},
			...(packedCalibration
				? {
						bindings: {
							calibration: {
								type: "f32_storage" as const,
								data: [...packedCalibration],
							},
						},
					}
				: {}),
		};
	}) as unknown as EffectPass[];
}

export function createWorkerPanoramaContribution(
	ctx: RenderFrameContext,
	runtime: WorkerPanoramaRuntime,
	providers?: WorkerPanoramaProviders,
): { preTransformPassResolver?: (input: FrameInput) => EffectPass[] } {
	if (!resolvePanoramicMetadata(ctx.mediaAsset)) return {};
	if (
		!readPanoramaFromParams({
			params: ctx.params,
			isPanoramic: true,
			allowOutOfDomainSphere: true,
		})
	) {
		return {};
	}
	return {
		preTransformPassResolver: (input) => {
			const built = buildWorkerPanoramaFrame({
				ctx,
				runtime,
				providers,
				input,
			});
			if (!built) return [];
			const base =
				providers?.modes.get("direct")?.provider ??
				directPanoramaStitchProvider;
			const spherePasses = ctx.panoramaSphereRequested
				? buildPanoramaSphereSource(
						base,
						built.entry.provider === base
							? built.frame
							: {
									...built.frame,
									calibration: base.createCalibration({
										sourceDevice: resolvePanoramicMetadata(ctx.mediaAsset)
											?.sourceDevice,
										dualLens: getEffectivePanoramaCalibration(ctx.mediaAsset),
									}),
								},
					)
				: [];
			return panoramaPassesToEffectPasses([
				...built.entry.provider.buildRenderFrame(built.frame).passes,
				...spherePasses,
			]);
		},
	};
}

/**
 * Async prepare for the Worker realm. `prepareHostSceneFrame` dispatches
 * `render.prepareFrame` before building pass lists, so the provider sees this
 * frame's verified inputs and can submit its capture passes.
 */
export function createWorkerPanoramaPrepare({
	providers,
	runtime,
	continuity,
	onResetInstance,
}: {
	providers: WorkerPanoramaProviders;
	runtime: WorkerPanoramaRuntime;
	continuity: {
		begin(input: {
			instanceKey: string;
			surfaceId?: string;
			mode: string;
			sourcePtsUs: number;
		}): { resetMode: string | null };
	};
	onResetInstance?: (
		mode: string,
		instanceKey: string,
		surfaceId?: string,
	) => Promise<void>;
}) {
	return async (ctx: RenderPrepareContext): Promise<void> => {
		const built = buildWorkerPanoramaFrame({
			ctx: {
				...ctx,
				resolveParam:
					ctx.resolveParam ?? ((_property, _time, fallback) => fallback),
				resolveDiscreteParam:
					ctx.resolveDiscreteParam ??
					((_property, _time, fallback) => fallback),
			},
			runtime,
			providers,
			input: {
				sourceFrame: ctx.sourceFrame,
				localTime: ctx.localTime,
				elementLocalTime: ctx.elementLocalTime,
				instanceKey: ctx.instanceKey,
				sourceInstanceKey: ctx.sourceInstanceKey ?? ctx.instanceKey,
				sourceTextureId: ctx.sourceTextureId,
				sourcePtsUs: ctx.sourcePtsUs,
				sourceWidth: ctx.sourceWidth,
				sourceHeight: ctx.sourceHeight,
				surfaceId: ctx.surfaceId,
			},
		});
		if (!built) return;
		const decision = continuity.begin({
			instanceKey: ctx.instanceKey,
			surfaceId: ctx.surfaceId,
			mode: built.mode,
			sourcePtsUs: ctx.sourcePtsUs,
		});
		if (decision.resetMode !== null && onResetInstance) {
			await onResetInstance(decision.resetMode, ctx.instanceKey, ctx.surfaceId);
		}
		// The rear sample the provider solves on must be uploaded into THIS
		// prepare submission: `frame-aux` references resolve only through the
		// registration the host turns into an upload before the passes run.
		if (built.frame.auxTextureId && built.rear) {
			ctx.registerPrepareTexture?.({
				id: built.frame.auxTextureId,
				frame: built.rear,
			});
		}
		const stitchRuntime = built.entry.runtime;
		if (
			!stitchRuntime?.prepareFrame ||
			!stitchRuntime.isAvailable() ||
			!stitchRuntime.stitchModes.includes(built.mode)
		) {
			return;
		}
		const submitPreparePasses = ctx.submitPreparePasses;
		const workerGpuPrograms = runtime.supportsGpuPrograms?.() === true;
		const {
			submitPreparePasses: _source,
			previewCapture,
			...prepareContext
		} = ctx;
		const prefetch = stitchRuntime.prefetchCapture?.bind(stitchRuntime);
		const mediaId = ctx.mediaAsset.id;
		const causalGyro =
			ctx.params["gyro.enabled"] === true &&
			(ctx.params["gyro.mode"] === "online" ||
				ctx.params["gyro.mode"] === "semi-online");
		const onCaptureReady =
			previewCapture && prefetch && typeof mediaId === "string" && !causalGyro
				? (slot: 0 | 1) => {
						const pair = runtime.getNextPair?.(
							mediaId,
							ctx.sourceInstanceKey,
							ctx.sourcePtsUs,
						);
						if (!pair) return;
						const wrap = (source: VideoFrame) => ({
							kind: "video-frame" as const,
							source,
							width: source.displayWidth,
							height: source.displayHeight,
							timestamp: source.timestamp / 1_000_000,
						});
						const next = buildWorkerPanoramaFrame({
							ctx: {
								...ctx,
								resolveParam:
									ctx.resolveParam ??
									((_property, _time, fallback) => fallback),
								resolveDiscreteParam:
									ctx.resolveDiscreteParam ??
									((_property, _time, fallback) => fallback),
							},
							runtime,
							providers,
							input: {
								...ctx,
								localTime: (pair.front.timestamp * 120_000) / 1_000_000,
								sourcePtsUs: pair.front.timestamp,
								sourceWidth: pair.front.displayWidth,
								sourceHeight: pair.front.displayHeight,
							},
							rearOverride: wrap(pair.rear),
						});
						if (!next?.frame.auxTextureId) return;
						previewCapture.schedule(
							wrap(pair.front),
							{ id: next.frame.auxTextureId, frame: wrap(pair.rear) },
							({ id, signal, submit }) =>
								prefetch(
									{
										...prepareContext,
										workerGpuPrograms,
										frame: next.frame,
										requestedStitchMode: next.mode,
										sourcePtsUs: next.frame.sourcePtsUs,
										frameIndex: id,
										submitPreparePasses: (passes) =>
											submit(passes.map((pass) => ({ ...pass }))),
									},
									{ id, signal, slot: slot === 0 ? 1 : 0 },
								),
						);
					}
				: undefined;
		await stitchRuntime.prepareFrame({
			...prepareContext,
			workerGpuPrograms,
			...(ctx.sourceVideoFrame && built.rear?.kind === "video-frame"
				? {
						decodedStereoFrames: [
							ctx.sourceVideoFrame,
							built.rear.source,
						] as const,
					}
				: {}),
			frame: built.frame,
			requestedStitchMode: built.mode,
			prefetchedCaptureId: previewCapture?.captureId,
			onCaptureReady,
			...(submitPreparePasses
				? {
						submitPreparePasses: (passes: readonly PanoramaRenderPass[]) =>
							submitPreparePasses(passes.map((pass) => ({ ...pass }))),
					}
				: {}),
		});
	};
}

export function getWorkerPanoramaShaders(providers?: WorkerPanoramaProviders) {
	const shaders = providers
		? providers.shaders
		: directPanoramaStitchProvider.registerShaders();
	return shaders.map((shader) => ({
		id: shader.id,
		wgslSource: shader.wgslSource,
		...(shader.onProgramPass ? { onProgramPass: true as const } : {}),
		...(shader.stage === undefined ? {} : { stage: shader.stage }),
		...(shader.entryPoint === undefined
			? {}
			: { entryPoint: shader.entryPoint }),
		...(shader.bindings === undefined
			? {}
			: { bindings: [...shader.bindings] }),
		withAux: shader.withSecondary === true,
		requiresStorage: true,
	}));
}

export { PANORAMA_DIRECT_SHADER_ID };
