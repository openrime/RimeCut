import {
	clearPanoramaRuntimeTelemetry,
	PANORAMA_OUTPUT_CAMERA_CONTRACT,
	reportPanoramaRuntimeTelemetry,
} from "@rimecut/panorama-contract";
import type {
	AnyInjectionHandler,
	CapabilityProvider,
	CompositorService,
	DecodedFrame,
	PluginHostServices,
	RimeCutFeatureModule,
	StabilizerMode,
} from "@rimecut/api";
import type { GyroFusionProvider } from "@rimecut/gyro-contract";
import {
	PUBLIC_GYRO_METHOD_CATALOG,
	resolveGyroMethodSelection,
} from "@rimecut/gyro-contract";
import {
	detectPanoramic,
	getMediaSourceFileName,
	resolvePanoramicMetadata,
} from "./detection";
import { buildPanoramaElementParams } from "./params";
import { buildPanoramaSphereSource } from "./sphere-source";
import { buildPanoramaTab } from "./panorama-tab";
import { panoramaMovementPresets } from "./movement-presets";
import { PanoramicBadge } from "./panorama-badge";
import {
	type PanoramaDescriptor,
	clampPanoramaProjection,
	getStabilizationTargetBasis,
	readPanoramaFromParams,
} from "./scene";
import { panoramaSkill } from "./skill";
import { panoramaMovementSkill } from "./movement-skill";
import { buildAudioSourceHandler } from "./audio";
import { panoramaThumbnailHandlers } from "./thumbnail";
import panoramaMessagesEn from "./i18n/en.json";
import panoramaMessagesZhCN from "./i18n/zh-CN.json";
import panoramaMessagesZhTW from "./i18n/zh-TW.json";
import panoramaMessagesJa from "./i18n/ja.json";
import panoramaMessagesEs from "./i18n/es.json";
import panoramaMessagesDe from "./i18n/de.json";
import panoramaMessagesFr from "./i18n/fr.json";
import panoramaMessagesIt from "./i18n/it.json";
import panoramaMessagesNl from "./i18n/nl.json";
import { loadPanoramaWasm, setPanoramaWasmAssetService } from "./wasm-runtime";
import type {
	PanoramaRenderFrameContext,
	PanoramaRenderPass,
	PanoramaRenderRollingShutter,
	PanoramaShaderRegistration,
	PanoramaStitchProvider,
	PanoramaStitchRuntime,
} from "@rimecut/panorama-contract";
import {
	getEffectivePanoramaCalibration,
	needsFrameCenterCorrections,
	readPanoramaStitchSettings,
} from "@rimecut/panorama-contract";
import { PanoramaContinuity } from "./continuity";
import {
	type StitchProviderEntry,
	clearStitchProviderEntries,
	getStitchBaseProvider,
	getStitchProviderEntries,
	getStitchProviderForMode,
	getStitchRuntimeForMode,
	resolveStitchMode,
	setStitchProviderEntries,
} from "./stitch-providers";

const RS_SAMPLE_COUNT = 128;
const READOUT_DIRECTION_CODE: Record<string, number> = {
	"top-to-bottom": 0,
	"bottom-to-top": 1,
	"left-to-right": 2,
	"right-to-left": 3,
};

let services: PluginHostServices | null = null;
let fallbackCompositor: CompositorService | null = null;
let nativeGpuPrepareDepth = 0;

const panoramaCompositorProxy: CompositorService = {
	ensureInitialized: (size) =>
		requirePanoramaCompositor().ensureInitialized(size),
	getCanvas: () => requirePanoramaCompositor().getCanvas(),
	syncTextures: (textures) =>
		requirePanoramaCompositor().syncTextures(textures),
	render: (frame) => requirePanoramaCompositor().render(frame),
	invalidateFrameCache: () =>
		requirePanoramaCompositor().invalidateFrameCache(),
	renderLastFrame: () => requirePanoramaCompositor().renderLastFrame(),
	downsampleLastFrame: (width, height) =>
		requirePanoramaCompositor().downsampleLastFrame?.(width, height) ?? null,
	downsampleLastFrameRgba: (width, height) =>
		requirePanoramaCompositor().downsampleLastFrameRgba?.(width, height) ??
		Promise.resolve(null),
	downsampleOutputTapRgba: (captureId, width, height) =>
		requirePanoramaCompositor().downsampleOutputTapRgba?.(
			captureId,
			width,
			height,
		) ?? Promise.resolve(null),
	releaseReadbackTap: () => requirePanoramaCompositor().releaseReadbackTap?.(),
	renderIndependent: (frame, textures) =>
		requirePanoramaCompositor().renderIndependent?.(frame, textures) ??
		Promise.resolve(null),
	captureLastFrameBitmap: (width, height) =>
		requirePanoramaCompositor().captureLastFrameBitmap?.(width, height) ??
		Promise.resolve(null),
	renderIndependentBitmap: (frame, textures, options) =>
		requirePanoramaCompositor().renderIndependentBitmap?.(
			frame,
			textures,
			options,
		) ?? Promise.resolve(null),
	releaseIndependentNamespace: (namespace) =>
		requirePanoramaCompositor().releaseIndependentNamespace?.(namespace),
	renderForExport: (frame, timestampSecs) =>
		requirePanoramaCompositor().renderForExport?.(frame, timestampSecs) ??
		Promise.resolve(),
	getLastRenderedFrame: () =>
		requirePanoramaCompositor().getLastRenderedFrame?.(),
	resetProgramResources: (namespace, surfaceId) =>
		Promise.resolve(
			requirePanoramaCompositor().resetProgramResources?.(namespace, surfaceId),
		),
};

function requirePanoramaCompositor(): CompositorService {
	const compositor = services?.compositor ?? fallbackCompositor;
	if (!compositor) throw new Error("Panorama is not initialized");
	return compositor;
}
const audioSource = buildAudioSourceHandler();

/**
 * Per-instance stitch continuity. A stitch-mode switch or a discontinuous
 * source PTS invalidates the provider's temporal state and its named GPU
 * resources; the shared tracker decides when a provider reset is due.
 */
const continuity = new PanoramaContinuity();

type InvokeNativeBinary = (
	pluginId: string,
	command: string,
	payload: Uint8Array,
) => Promise<Uint8Array>;

const panoramaFeature: RimeCutFeatureModule = {
	id: "panorama",
	name: "Panorama / 360°",

	i18n: {
		namespace: "plugin.panorama",
		messages: {
			en: panoramaMessagesEn,
			"zh-CN": panoramaMessagesZhCN,
			"zh-TW": panoramaMessagesZhTW,
			ja: panoramaMessagesJa,
			es: panoramaMessagesEs,
			de: panoramaMessagesDe,
			fr: panoramaMessagesFr,
			it: panoramaMessagesIt,
			nl: panoramaMessagesNl,
		},
	},

	async init(hostServices) {
		fallbackCompositor = hostServices.compositor;
		services = hostServices;
		setPanoramaWasmAssetService(hostServices.assets);
		const providers = hostServices.capabilities.getAll(
			"compute.panorama.stitch/v1",
		) as readonly PanoramaStitchProvider[];
		if (providers.length === 0) {
			console.warn(
				"[panorama] compute.panorama.stitch/v1 has no registered provider; projection is unavailable",
			);
			clearStitchProviderEntries();
			return;
		}
		const compositor = hostServices.compositor;
		let invokeNativeBinary: InvokeNativeBinary | undefined;
		let invokeNativeGpuProgram: Parameters<
			NonNullable<PanoramaStitchProvider["initRuntime"]>
		>[0]["invokeNativeGpuProgram"];
		if (
			hostServices.platform === "windows" &&
			providers.some((provider) => typeof provider.initRuntime === "function")
		) {
			try {
				// Tauri-only package; a static import would pull the native host
				// into Web builds where it does not exist. Providers route their CPU
				// solvers (and any other plugin binary) through it.
				const native = await import("@rimecut/native-host");
				if (typeof native.invokeNativeBinary !== "function") {
					throw new Error("Native binary invoke is unavailable");
				}
				invokeNativeBinary = native.invokeNativeBinary;
				invokeNativeGpuProgram = native.invokeNativeGpuProgram;
			} catch (error) {
				console.warn(
					"[panorama] Native binary bridge unavailable; providers run without it:",
					error,
				);
			}
		}
		const entries: StitchProviderEntry[] = [];
		for (const provider of providers) {
			if (provider.outputCameraContract !== PANORAMA_OUTPUT_CAMERA_CONTRACT) {
				console.warn(
					`[panorama] incompatible output camera contract for provider "${provider.id}"; provider rejected`,
				);
				continue;
			}
			let runtime: PanoramaStitchRuntime | null = null;
			if (typeof provider.initRuntime === "function") {
				try {
					runtime =
						(await provider.initRuntime({
							platform: hostServices.platform,
							get nativeCompositor() {
								return (
									nativeGpuPrepareDepth > 0 || compositor.nativeGpu === true
								);
							},
							resetProgramResources: (namespace, surfaceId) =>
								Promise.resolve(
									compositor.resetProgramResources?.(namespace, surfaceId),
								),
							reportTelemetry: reportPanoramaRuntimeTelemetry,
							invokeNativeBinary,
							invokeNativeGpuProgram,
						})) ?? null;
				} catch (error) {
					// An optional provider that cannot bring up its runtime must not
					// take the Public core down with it. Its modes simply do not
					// appear; a stateless provider's modes are unaffected.
					console.warn(
						`[panorama] stitch runtime initialization failed for "${provider.id}"; its modes are unavailable:`,
						error,
					);
				}
			}
			entries.push({ provider, runtime });
		}
		setStitchProviderEntries(entries);
	},

	provideWasmModule() {
		return loadPanoramaWasm();
	},

	getProviders(): readonly CapabilityProvider[] {
		const compositor =
			services?.compositor ?? fallbackCompositor ?? panoramaCompositorProxy;
		return [
			{
				providerId: "org.rimecut.panorama-framework",
				capability: "render.frame.compositor/v1",
				implementation: compositor,
				source: "manifest",
			},
		];
	},

	async dispose() {
		const entries = getStitchProviderEntries();
		for (const { runtime } of entries) {
			if (!runtime) continue;
			try {
				await runtime.dispose();
			} catch (error) {
				console.warn("[panorama] stitch runtime dispose failed:", error);
			}
		}
		for (const { provider } of entries) {
			if (typeof provider.dispose !== "function") continue;
			try {
				await provider.dispose();
			} catch (error) {
				console.warn("[panorama] stitch provider dispose failed:", error);
			}
		}
		clearStitchProviderEntries();
		continuity.clear();
		clearPanoramaRuntimeTelemetry();
		services = null;
		fallbackCompositor = null;
	},

	getHandlers(): readonly AnyInjectionHandler[] {
		return [
			{
				featureId: "panorama",
				point: "media.typeDetect",
				handle: (ctx) => {
					const extension = ctx.fileName
						.slice(ctx.fileName.lastIndexOf("."))
						.toLowerCase();
					return [".insv", ".osv", ".360"].includes(extension)
						? { mediaType: "video" }
						: undefined;
				},
			},
			{
				featureId: "panorama",
				point: "media.probe",
				handle: (ctx) => {
					if (ctx.mediaType !== "video") return {};
					const panoramic = detectPanoramic(
						ctx.width,
						ctx.height,
						getMediaSourceFileName(ctx.source),
					);
					return panoramic ? { panoramic } : {};
				},
			},
			{
				featureId: "panorama",
				point: "media.decodeOpen",
				handle: (ctx) => {
					const panoramic = resolvePanoramicMetadata(ctx.metadata);
					if (!panoramic?.needsStitching) return undefined;
					if ((ctx.videoTrackCount ?? 0) >= 2 || panoramic.trackCount === 2) {
						return { dualTrack: { primary: 0, secondary: 1 } };
					}
					return undefined;
				},
			},
			{
				featureId: "panorama",
				point: "media.insertClip",
				handle: (ctx) => {
					if (ctx.elementType !== "video") return {};
					const panoramic = resolvePanoramicMetadata(ctx.metadata);
					if (!panoramic) return {};
					const gyroProvider = services?.capabilities.get(
						"compute.gyro.fusion/v1",
					) as GyroFusionProvider | undefined;
					const gyro = ctx.metadata.gyro as
						| {
								hasImu?: boolean;
								hasQuaternions?: boolean;
								hasCurrentOrientations?: boolean;
								hasDeviceStabilization?: boolean;
								defaultSyncOffsetMs?: number;
								frameReadoutTime?: number;
								frameReadoutDirection?: string;
						  }
						| undefined;
					const baseCatalog =
						gyroProvider?.methodCatalog ?? PUBLIC_GYRO_METHOD_CATALOG;
					const catalog =
						baseCatalog.resolveForAsset?.(ctx.metadata) ?? baseCatalog;
					const telemetryPending = ctx.metadata.telemetryStatus === "pending";
					const selection =
						!telemetryPending &&
						gyro &&
						(gyro.hasImu ||
							gyro.hasQuaternions ||
							gyro.hasCurrentOrientations ||
							gyro.hasDeviceStabilization) &&
						catalog.modes.length > 0 &&
						catalog.fusion.length > 0 &&
						catalog.smoothing.length > 0
							? resolveGyroMethodSelection(catalog, { panoramic: true })
							: undefined;
					const gravityAssist =
						catalog.fusion.find((method) => method.id === selection?.fusion)
							?.gravityAssist ?? false;
					return {
						params: {
							"panorama.mode": "erp",
							"panorama.debugView": "erp2",
							// Leave the methods unset while telemetry is pending. The
							// stabilizer resolves defaults once the source is usable.
							...(telemetryPending
								? {
										"gyro.enabled": true,
										"gyro.rollingShutterEnabled": true,
									}
								: {}),
							...(gyro && selection
								? {
										"gyro.enabled": true,
										"gyro.mode": selection.mode,
										...(selection.mode === "offline"
											? {
													"gyro.fusionMethod": selection.fusion,
													"gyro.smoothingMethod": selection.smoothing,
													"gyro.gravityAssist": gravityAssist,
												}
											: {
													"gyro.onlineFusionMethod": selection.fusion,
													"gyro.onlineSmoothingMethod": selection.smoothing,
													"gyro.onlineGravityAssist": gravityAssist,
												}),
										"gyro.smoothness": 1,
										"gyro.perAxis": false,
										"gyro.smoothnessPitch": 0.5,
										"gyro.smoothnessYaw": 0.5,
										"gyro.smoothnessRoll": 0.5,
										"gyro.syncOffset": gyro.defaultSyncOffsetMs ?? 0,
										"gyro.rollingShutterEnabled": true,
										"gyro.frameReadoutTime": gyro.frameReadoutTime ?? 0,
										"gyro.frameReadoutDirection":
											gyro.frameReadoutDirection ?? "top-to-bottom",
									}
								: {}),
						},
						canvasSize: { width: 1920, height: 960 },
					};
				},
			},
			{
				featureId: "panorama",
				point: "media.formatRegister",
				handle: () => ({
					extensions: [".osv", ".insv", ".360"],
					mimeTypes: [],
					mediaType: "video",
					container: "mp4",
				}),
			},
			{
				featureId: "panorama",
				point: "render.shaderRegister",
				handle: () => {
					const seen = new Set<string>();
					const shaders: PanoramaShaderRegistration[] = [];
					for (const { provider } of getStitchProviderEntries()) {
						for (const shader of provider.registerShaders()) {
							if (seen.has(shader.id)) continue;
							seen.add(shader.id);
							shaders.push(shader);
						}
					}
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
						...(shader.withSecondary === undefined
							? {}
							: { withAux: shader.withSecondary }),
						...(shader.requiresStorage === undefined
							? {}
							: { requiresStorage: shader.requiresStorage }),
					}));
				},
			},
			{
				featureId: "panorama",
				point: "render.prepareFrame",
				handle: async (ctx) => {
					const storedMode =
						ctx.panoramaRenderTypeOverride ?? ctx.params["panorama.stitchMode"];
					const requestedStitchMode = resolveStitchMode(storedMode);
					if (requestedStitchMode === null) return;
					const decision = continuity.begin({
						instanceKey: ctx.instanceKey,
						surfaceId: ctx.surfaceId,
						mode: requestedStitchMode,
						sourcePtsUs: ctx.sourcePtsUs,
					});
					if (decision.resetMode !== null) {
						// Seek or mode/provider switch: drop the state the PREVIOUS
						// mode's runtime owns (and, through its own reset, its named GPU
						// resources) before the new frame is prepared. Readbacks from
						// the old position are never handed to the new position's
						// state. Scope the reset to this instance: other instances may
						// already have prepared this scene frame and their band atlas
						// must survive.
						const previousRuntime = getStitchRuntimeForMode(decision.resetMode);
						if (previousRuntime) {
							try {
								if (previousRuntime.resetInstance) {
									await previousRuntime.resetInstance(
										ctx.instanceKey,
										ctx.surfaceId,
									);
								} else {
									await previousRuntime.reset?.();
								}
							} catch (error) {
								console.warn("[panorama] stitch runtime reset failed:", error);
							}
						}
					}
					const runtime = getStitchRuntimeForMode(requestedStitchMode);
					if (
						!runtime ||
						!runtime.prepareFrame ||
						!runtime.isAvailable() ||
						!runtime.stitchModes.includes(requestedStitchMode)
					) {
						return;
					}
					// Adaptive solves from THIS frame's inputs, so prepare gets the
					// same projection/calibration/rear/rolling-shutter state its
					// render frame would receive.
					let frame: PanoramaRenderFrameContext | undefined;
					let decodedStereoFrames:
						| readonly [VideoFrame, VideoFrame]
						| undefined;
					const host = services;
					const provider = getStitchProviderForMode(requestedStitchMode);
					const pano = resolvePanoramicMetadata(ctx.mediaAsset);
					const staticDesc = readPanoramaFromParams({
						params: ctx.params,
						isPanoramic: true,
						allowOutOfDomainSphere: true,
					});
					if (
						host &&
						provider &&
						pano &&
						staticDesc &&
						ctx.resolveParam &&
						ctx.resolveDiscreteParam
					) {
						const resolveParam = ctx.resolveParam;
						const resolveDiscreteParam = ctx.resolveDiscreteParam;
						const assetId = ctx.mediaAsset.id as string | undefined;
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
						const isStabEnabled =
							!!ctx.params["gyro.enabled"] &&
							!!(
								gyro?.hasImu ||
								gyro?.hasQuaternions ||
								gyro?.hasCurrentOrientations ||
								gyro?.hasDeviceStabilization
							);
						const embeddedCalibration = getEffectivePanoramaCalibration(
							ctx.mediaAsset,
						);
						const needsStitch = !!pano.needsStitching;
						const timestampUs = Math.round(ctx.sourcePtsUs);
						const basis = getStabilizationTargetBasis(
							pano.sourceDevice,
							embeddedCalibration,
						);
						const readoutTimeMs =
							typeof ctx.params["gyro.frameReadoutTime"] === "number" &&
							(ctx.params["gyro.frameReadoutTime"] as number) >= 0
								? (ctx.params["gyro.frameReadoutTime"] as number)
								: (gyro?.frameReadoutTime ?? 0);
						const stabilizationMode: StabilizerMode =
							(ctx.params["gyro.mode"] as StabilizerMode | undefined) ??
							"offline";
						const causalStabilization = stabilizationMode !== "offline";
						const stabCorrection =
							isStabEnabled && assetId
								? host.stabilizer.getCorrection(assetId, timestampUs, {
										readoutTimeMs,
										sourceDevice: pano.sourceDevice,
										targetBasis: basis,
										mode: stabilizationMode,
										online: causalStabilization,
									})
								: undefined;
						const directionName =
							(ctx.params["gyro.frameReadoutDirection"] as
								| string
								| undefined) === "auto" ||
							!ctx.params["gyro.frameReadoutDirection"]
								? (gyro?.frameReadoutDirection ?? "top-to-bottom")
								: (ctx.params["gyro.frameReadoutDirection"] as string);
						const directionCode = READOUT_DIRECTION_CODE[directionName] ?? 0;
						const rsCorrections =
							isStabEnabled &&
							assetId &&
							ctx.params["gyro.rollingShutterEnabled"] === true &&
							readoutTimeMs > 0 &&
							stabCorrection
								? host.stabilizer.getRollingShutterCorrections(
										assetId,
										timestampUs,
										{
											readoutTimeMs,
											sourceDevice: pano.sourceDevice,
											targetBasis: basis,
											direction: directionCode,
											sampleCount: RS_SAMPLE_COUNT,
											mode: stabilizationMode,
											online: causalStabilization,
										},
									)
								: undefined;
						const frameCenterCorrections =
							assetId !== undefined &&
							rsCorrections &&
							needsFrameCenterCorrections(requestedStitchMode)
								? host.stabilizer.getRollingShutterCorrections(
										assetId,
										timestampUs,
										{
											readoutTimeMs,
											sourceDevice: pano.sourceDevice,
											targetBasis: basis,
											direction: directionCode,
											sampleCount: RS_SAMPLE_COUNT,
											target: "frame-center",
											mode: stabilizationMode,
											online: causalStabilization,
										},
									)
								: undefined;
						let auxTextureId: string | undefined;
						let auxTextureSource: DecodedFrame | undefined;
						let auxTextureWidth: number | undefined;
						let auxTextureHeight: number | undefined;
						let rearPtsUs: number | undefined;
						let hasSecondaryFrame = false;
						if (needsStitch && assetId) {
							const rear = ctx.sourceFrame?.pairedRear;
							if (!rear)
								throw new Error(
									"Panorama stereo sample unavailable during preparation",
								);
							if (
								ctx.sourceFrame?.kind === "video-frame" &&
								rear.kind === "video-frame"
							) {
								decodedStereoFrames = [ctx.sourceFrame.source, rear.source];
							}
							hasSecondaryFrame = true;
							auxTextureId =
								rear.kind === "native-texture"
									? rear.textureId
									: `pano-rear:${ctx.sourceTextureId}`;
							auxTextureSource = rear;
							auxTextureWidth = rear.width;
							auxTextureHeight = rear.height;
							rearPtsUs = Math.round(rear.timestamp * 1_000_000);
							// The host uploads this exact sample before the prepare
							// submission so `frame-aux` sees THIS frame's rear pixels,
							// not the previous frame's. The provider never touches the
							// compositor directly.
							ctx.registerPrepareTexture?.({
								id: auxTextureId,
								frame: rear,
							});
						}
						const mode = resolveDiscreteParam(
							"panorama.mode",
							ctx.elementLocalTime,
							staticDesc.mode,
						);
						const projectionMode =
							mode === "little-planet" || mode === "erp" || mode === "avm"
								? mode
								: staticDesc.mode;
						const evaluatedProjection = clampPanoramaProjection({
							mode: projectionMode,
							fov: resolveParam(
								"panorama.fov",
								ctx.elementLocalTime,
								staticDesc.fov,
							),
							avmDistance: resolveParam(
								"panorama.avmDistance",
								ctx.elementLocalTime,
								staticDesc.avmDistance,
							),
							distortion: resolveParam(
								"panorama.distortion",
								ctx.elementLocalTime,
								staticDesc.distortion,
							),
							pan: resolveParam(
								"panorama.pan",
								ctx.elementLocalTime,
								staticDesc.pan,
							),
							tilt: resolveParam(
								"panorama.tilt",
								ctx.elementLocalTime,
								staticDesc.tilt,
							),
							roll: resolveParam(
								"panorama.roll",
								ctx.elementLocalTime,
								staticDesc.roll,
							),
						});
						frame = {
							instanceKey: ctx.instanceKey,
							previewSessionId: ctx.previewSessionId,
							surfaceId: ctx.surfaceId,
							localTime: ctx.localTime,
							elementLocalTime: ctx.elementLocalTime,
							sourceTextureId: ctx.sourceTextureId,
							sourcePtsUs: ctx.sourcePtsUs,
							sourceWidth: ctx.sourceWidth,
							sourceHeight: ctx.sourceHeight,
							outputWidth: ctx.outputWidth,
							outputHeight: ctx.outputHeight,
							auxTextureId,
							auxTextureSource,
							auxTextureWidth,
							auxTextureHeight,
							rearPtsUs,
							projection: {
								...evaluatedProjection,
								stabilizationQuaternion: stabCorrection,
								rollingShutterCorrections: rsCorrections,
								rollingShutterAxis: directionCode >= 2 ? 1 : 0,
								rollingShutterOffset: rsCorrections
									? provider.createCalibration({
											sourceDevice: pano.sourceDevice,
											dualLens: embeddedCalibration,
										}).packed.length
									: undefined,
							},
							requestedStitchMode,
							calibration: provider.createCalibration({
								sourceDevice: pano.sourceDevice,
								dualLens: embeddedCalibration,
							}),
							stabilizationQuaternion: stabCorrection,
							rollingShutter: rsCorrections
								? {
										corrections: rsCorrections,
										axis: (directionCode >= 2 ? 1 : 0) as 0 | 1,
										direction: directionCode,
										readoutTimeMs,
										frameCenterCorrections,
									}
								: undefined,
							needsStitch,
							hasSecondaryFrame,
							debugStitchOnly: false,

							...readPanoramaStitchSettings(ctx.params, requestedStitchMode),
						};
					}
					const prefetch = runtime.prefetchCapture?.bind(runtime);
					const preparedFrame = frame;
					const previewCapture = ctx.previewCapture;
					const schedule = previewCapture?.scheduleNativePair;
					const onCaptureReady =
						prefetch && schedule && preparedFrame
							? (slot: 0 | 1, orderedPlayback?: boolean) => {
									schedule(
										async ({
											id,
											signal,
											front,
											rear,
											rearTextureId,
											submit,
										}) => {
											// A causal stabilizer must advance only when processing
											// the current frame. Still decode the successor in parallel.
											if (preparedFrame.rollingShutter) return;
											const sourcePtsUs = Math.round(
												front.timestamp * 1_000_000,
											);
											await prefetch(
												{
													instanceKey: ctx.instanceKey,
													surfaceId: ctx.surfaceId,
													localTime: ctx.localTime,
													elementLocalTime: ctx.elementLocalTime,
													sourceTextureId: ctx.sourceTextureId,
													sourcePtsUs,
													sourceWidth: front.width,
													sourceHeight: front.height,
													requestedStitchMode,
													frameIndex: id,
													frame: {
														...preparedFrame,
														sourcePtsUs,
														sourceWidth: front.width,
														sourceHeight: front.height,
														auxTextureId: rearTextureId,
														auxTextureSource: rear,
														auxTextureWidth: rear.width,
														auxTextureHeight: rear.height,
														rearPtsUs: Math.round(rear.timestamp * 1_000_000),
													},
													submitPreparePasses: (passes) =>
														submit(passes.map((pass) => ({ ...pass }))),
												},
												{ id, signal, slot: slot === 0 ? 1 : 0 },
											);
										},
										orderedPlayback,
									);
								}
							: undefined;
					if (ctx.nativeGpu === true) nativeGpuPrepareDepth += 1;
					try {
						await runtime.prepareFrame({
							prefetchedCaptureId: previewCapture?.captureId,
							onCaptureReady,
							...(decodedStereoFrames ? { decodedStereoFrames } : {}),
							...(frame ? { frame } : {}),
							instanceKey: ctx.instanceKey,
							surfaceId: ctx.surfaceId,
							localTime: ctx.localTime,
							elementLocalTime: ctx.elementLocalTime,
							sourceTextureId: ctx.sourceTextureId,
							sourcePtsUs: ctx.sourcePtsUs,
							sourceWidth: ctx.sourceWidth,
							sourceHeight: ctx.sourceHeight,
							requestedStitchMode,
							frameIndex: ctx.frameIndex,
							...(ctx.submitPreparePasses
								? {
										submitPreparePasses: (
											passes: readonly PanoramaRenderPass[],
											nativeGpuStep: Parameters<
												NonNullable<typeof ctx.submitPreparePasses>
											>[1],
										) =>
											ctx.submitPreparePasses?.(
												passes.map((pass) => ({ ...pass })),
												nativeGpuStep,
											) ?? Promise.resolve([]),
									}
								: {}),
						});
					} finally {
						if (ctx.nativeGpu === true) nativeGpuPrepareDepth -= 1;
					}
				},
			},
			{
				featureId: "panorama",
				point: "render.framePresented",
				handle: async (ctx) => {
					const preparedMode = continuity.modeFor(
						ctx.instanceKey,
						ctx.surfaceId,
					);
					if (preparedMode === undefined) return;
					const runtime = getStitchRuntimeForMode(preparedMode);
					if (
						!runtime?.onFramePresented ||
						!runtime.stitchModes.includes(preparedMode)
					) {
						return;
					}
					await runtime.onFramePresented({
						instanceKey: ctx.instanceKey,
						surfaceId: ctx.surfaceId,
						frameIndex: ctx.frameIndex,
						sourcePtsUs: ctx.sourcePtsUs,
						requestedStitchMode: preparedMode,
						presented: ctx.presented,
						...(ctx.preparationFailed ? { preparationFailed: true } : {}),
						...(ctx.submitPasses
							? {
									submitPasses: (passes: readonly PanoramaRenderPass[]) =>
										ctx.submitPasses?.(passes.map((pass) => ({ ...pass }))) ??
										Promise.resolve([]),
								}
							: {}),
					});
				},
			},
			{
				featureId: "panorama",
				point: "render.surfaceDispose",
				handle: async (ctx) => {
					// A one-shot cover/thumbnail surface is torn down after its
					// capture. Its continuity entries and provider sessions would
					// otherwise live until the whole runtime disposes.
					continuity.clearSurface(ctx.surfaceId);
					for (const { runtime } of getStitchProviderEntries()) {
						if (!runtime?.releaseSurface) continue;
						try {
							await runtime.releaseSurface(ctx.surfaceId);
						} catch (error) {
							console.warn("[panorama] surface teardown failed:", error);
						}
					}
				},
			},
			{
				featureId: "panorama",
				point: "render.frame",
				handle: (ctx) => {
					const host = services;
					const storedStitchMode =
						ctx.panoramaRenderTypeOverride ?? ctx.params["panorama.stitchMode"];
					const requestedStitchMode = resolveStitchMode(storedStitchMode);
					if (!host || requestedStitchMode === null) return {};
					// A mode this build cannot serve still renders the stateless base
					// projection: never silently switch the element to another mode.
					const base = getStitchBaseProvider();
					const provider =
						getStitchProviderForMode(requestedStitchMode) ?? base;
					if (!provider) return {};
					const pano = resolvePanoramicMetadata(ctx.mediaAsset);
					if (!pano) return {};
					const staticDesc = readPanoramaFromParams({
						params: ctx.params,
						isPanoramic: true,
						allowOutOfDomainSphere: true,
					});
					if (!staticDesc) return {};
					const assetId = ctx.mediaAsset.id as string | undefined;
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
					const isStabEnabled =
						!!ctx.params["gyro.enabled"] &&
						!!(
							gyro?.hasImu ||
							gyro?.hasQuaternions ||
							gyro?.hasCurrentOrientations ||
							gyro?.hasDeviceStabilization
						);
					const embeddedCalibration = getEffectivePanoramaCalibration(
						ctx.mediaAsset,
					);
					const needsStitch = !!pano.needsStitching;
					const runtime = getStitchRuntimeForMode(requestedStitchMode);
					const runtimeSupportsMode =
						runtime?.stitchModes.includes(requestedStitchMode) === true &&
						runtime.isAvailable();
					const calibration = provider.createCalibration({
						sourceDevice: pano.sourceDevice,
						dualLens: embeddedCalibration,
					});
					const preTransformPassResolver = ({
						localTime,
						elementLocalTime,
						instanceKey,
						surfaceId,
						sourceTextureId,
						sourceFrame,
						sourcePtsUs,
						sourceWidth,
						sourceHeight,
					}: {
						localTime: number;
						elementLocalTime: number;
						instanceKey: string;
						sourceInstanceKey: string;
						surfaceId?: string;
						sourceTextureId: string;
						sourceFrame?: DecodedFrame | null;
						sourcePtsUs: number;
						sourceWidth: number;
						sourceHeight: number;
					}) => {
						const mode = ctx.resolveDiscreteParam(
							"panorama.mode",
							elementLocalTime,
							staticDesc.mode,
						);
						if (mode !== "little-planet" && mode !== "erp" && mode !== "avm") {
							throw new Error(
								`Unsupported panorama projection: ${String(mode)}`,
							);
						}
						const desc: PanoramaDescriptor = clampPanoramaProjection({
							mode,
							fov: ctx.resolveParam(
								"panorama.fov",
								elementLocalTime,
								staticDesc.fov,
							),
							avmDistance: ctx.resolveParam(
								"panorama.avmDistance",
								elementLocalTime,
								staticDesc.avmDistance,
							),
							distortion: ctx.resolveParam(
								"panorama.distortion",
								elementLocalTime,
								staticDesc.distortion,
							),
							pan: ctx.resolveParam(
								"panorama.pan",
								elementLocalTime,
								staticDesc.pan,
							),
							tilt: ctx.resolveParam(
								"panorama.tilt",
								elementLocalTime,
								staticDesc.tilt,
							),
							roll: ctx.resolveParam(
								"panorama.roll",
								elementLocalTime,
								staticDesc.roll,
							),
						});
						// A 60fps project can present one 30fps source frame twice. Gyro/RS
						// calibration belongs to the decoded sample, not the output tick.
						const timestampUs = Math.round(sourcePtsUs);
						const basis = getStabilizationTargetBasis(
							pano.sourceDevice,
							embeddedCalibration,
						);
						const readoutTimeMs =
							typeof ctx.params["gyro.frameReadoutTime"] === "number" &&
							(ctx.params["gyro.frameReadoutTime"] as number) >= 0
								? (ctx.params["gyro.frameReadoutTime"] as number)
								: (gyro?.frameReadoutTime ?? 0);
						const requestedStabilizationMode = ctx.params["gyro.mode"] as
							| "online"
							| "semi-online"
							| "offline"
							| undefined;
						const stabilizationMode: StabilizerMode =
							requestedStabilizationMode ?? "offline";
						const causalStabilization = stabilizationMode !== "offline";
						const stabCorrection =
							isStabEnabled && assetId
								? host.stabilizer.getCorrection(assetId, timestampUs, {
										readoutTimeMs,
										sourceDevice: pano.sourceDevice,
										targetBasis: basis,
										mode: stabilizationMode,
										online: causalStabilization,
									})
								: undefined;
						const directionName =
							(ctx.params["gyro.frameReadoutDirection"] as
								| string
								| undefined) === "auto" ||
							!ctx.params["gyro.frameReadoutDirection"]
								? (gyro?.frameReadoutDirection ?? "top-to-bottom")
								: (ctx.params["gyro.frameReadoutDirection"] as string);
						const directionCode = READOUT_DIRECTION_CODE[directionName] ?? 0;
						const rsCorrections =
							isStabEnabled &&
							assetId &&
							ctx.params["gyro.rollingShutterEnabled"] === true &&
							readoutTimeMs > 0 &&
							stabCorrection
								? host.stabilizer.getRollingShutterCorrections(
										assetId,
										timestampUs,
										{
											readoutTimeMs,
											sourceDevice: pano.sourceDevice,
											targetBasis: basis,
											direction: directionCode,
											sampleCount: RS_SAMPLE_COUNT,
											mode: stabilizationMode,
											online: causalStabilization,
										},
									)
								: undefined;
						const frameCenterCorrections =
							runtimeSupportsMode &&
							needsFrameCenterCorrections(requestedStitchMode) &&
							assetId !== undefined &&
							rsCorrections
								? host.stabilizer.getRollingShutterCorrections(
										assetId,
										timestampUs,
										{
											readoutTimeMs,
											sourceDevice: pano.sourceDevice,
											targetBasis: basis,
											direction: directionCode,
											sampleCount: RS_SAMPLE_COUNT,
											target: "frame-center",
											mode: stabilizationMode,
											online: causalStabilization,
										},
									)
								: undefined;
						let hasSecondaryFrame = false;
						let auxTextureId: string | undefined;
						let auxTextureSource: DecodedFrame | undefined;
						let auxTextureWidth: number | undefined;
						let auxTextureHeight: number | undefined;
						let rearPtsUs: number | undefined;
						if (needsStitch && assetId) {
							const rear = sourceFrame?.pairedRear;
							if (!rear)
								throw new Error(
									"Panorama stereo sample unavailable during pass resolution",
								);
							hasSecondaryFrame = true;
							auxTextureId =
								rear.kind === "native-texture"
									? rear.textureId
									: `pano-rear:${sourceTextureId}`;
							auxTextureSource = rear;
							auxTextureWidth = rear.width;
							auxTextureHeight = rear.height;
							rearPtsUs = Math.round(rear.timestamp * 1_000_000);
						}
						const rollingShutter: PanoramaRenderRollingShutter | undefined =
							rsCorrections
								? {
										corrections: rsCorrections,
										axis: (directionCode >= 2 ? 1 : 0) as 0 | 1,
										direction: directionCode,
										readoutTimeMs,
										frameCenterCorrections,
									}
								: undefined;
						const frame: PanoramaRenderFrameContext = {
							instanceKey,
							previewSessionId: ctx.previewSessionId,
							surfaceId,
							localTime,
							elementLocalTime,
							sourceTextureId,
							sourcePtsUs,
							sourceWidth,
							sourceHeight,
							outputWidth: ctx.outputWidth,
							outputHeight: ctx.outputHeight,
							auxTextureId,
							auxTextureSource,
							auxTextureWidth,
							auxTextureHeight,
							rearPtsUs,
							projection: {
								mode: desc.mode,
								fov: desc.fov,
								avmDistance: desc.avmDistance,
								distortion: desc.distortion,
								pan: desc.pan,
								tilt: desc.tilt,
								roll: desc.roll,
								stabilizationQuaternion: stabCorrection,
								rollingShutterCorrections: rsCorrections,
								rollingShutterAxis: rollingShutter?.axis,
								rollingShutterOffset: rsCorrections
									? calibration.packed.length
									: undefined,
							},
							requestedStitchMode,
							calibration,
							stabilizationQuaternion: stabCorrection,
							rollingShutter,
							needsStitch,
							hasSecondaryFrame,
							debugStitchOnly: false,
							outputTapRequested: ctx.panoramaOutputTapRequested,

							...readPanoramaStitchSettings(ctx.params, requestedStitchMode),
						};
						const spherePasses =
							ctx.panoramaSphereRequested && base
								? buildPanoramaSphereSource(
										base,
										provider === base
											? frame
											: {
													...frame,
													calibration: base.createCalibration({
														sourceDevice: pano.sourceDevice,
														dualLens: embeddedCalibration,
													}),
												},
									)
								: [];
						return [
							...provider.buildRenderFrame(frame).passes,
							...spherePasses,
						].map((pass) => {
							// Every program field (op/namespace/dispatch/textures/storage/
							// resources/target/copy/clear/readback) is forwarded verbatim;
							// only the calibration payload changes shape for the host.
							const { packedCalibration, ...program } = pass;
							return {
								...program,
								uniforms: {},
								bindings: {
									calibration: {
										type: "f32_storage" as const,
										data: [...packedCalibration],
									},
								},
							};
						});
					};
					return { preTransformPassResolver };
				},
			},
			{
				featureId: "panorama",
				point: "clip.params",
				handle: (ctx) =>
					ctx.elementType === "video" ? buildPanoramaElementParams() : [],
			},
			{
				featureId: "panorama",
				point: "ui.movementPresets",
				handle: () => panoramaMovementPresets,
			},
			{
				featureId: "panorama",
				point: "ui.propertyTabs",
				handle: (ctx) =>
					ctx.elementType === "video" &&
					resolvePanoramicMetadata(ctx.mediaAsset ?? {})
						? [
								buildPanoramaTab({
									element: ctx.element,
									mediaAsset: ctx.mediaAsset,
								}),
							]
						: [],
			},
			{
				featureId: "panorama",
				point: "ui.assetBadges",
				handle: (asset) => {
					const pano = resolvePanoramicMetadata(asset);
					return pano ? (
						<PanoramicBadge needsStitching={pano.needsStitching} />
					) : null;
				},
			},
			{
				featureId: "panorama",
				point: "clip.bounds",
				handle: (ctx) =>
					ctx.elementType === "video" &&
					resolvePanoramicMetadata(ctx.mediaAsset ?? {})
						? ctx.canvasSize
						: undefined,
			},
			{
				featureId: "panorama",
				point: "ai.skills",
				handle: () => [panoramaSkill, panoramaMovementSkill],
			},
			{
				featureId: "panorama",
				point: "audio.source",
				handle: (ctx) => audioSource.resolveSource(ctx),
			},
			{
				featureId: "panorama",
				point: "audio.dispose",
				handle: () => {
					audioSource.dispose?.();
					return undefined;
				},
			},
			...panoramaThumbnailHandlers,
		];
	},
};

export const panoramaFeatureModule = panoramaFeature;
export default panoramaFeature;

/**
 * Test-only: seed the internal stitch runtime map. Production code
 * MUST NOT call this — runtimes come from `provider.initRuntime()`
 * during `init()`. Used by test doubles that cannot bring up the real
 * WASM compositor or the Tauri native-binary bridge.
 */
export function __setStitchRuntimeForTest(
	mode: string,
	runtime: PanoramaStitchRuntime | null,
): void {
	const entries = getStitchProviderEntries();
	const entry = entries.find((candidate) =>
		candidate.provider.stitchModes.includes(mode),
	);
	if (!entry) {
		console.warn(
			`[panorama] no provider serves stitch mode "${mode}"; runtime not seeded`,
		);
		return;
	}
	setStitchProviderEntries(
		entries.map((candidate) =>
			candidate === entry ? { ...candidate, runtime } : candidate,
		),
	);
}

export function __setStitchProviderForTest(
	provider: PanoramaStitchProvider | null,
): void {
	if (!provider) {
		clearStitchProviderEntries();
		return;
	}
	const existing = getStitchProviderEntries().find(
		(candidate) => candidate.provider === provider,
	);
	setStitchProviderEntries([existing ?? { provider, runtime: null }]);
}

export type {
	PanoramaCalibration,
	PanoramaProjectionRequest,
	PanoramaShaderRegistration,
	PanoramaStitchPass,
	PanoramaStitchProvider,
} from "@rimecut/panorama-contract";
