import {
	encodeVideoFrameTimes,
	decodeVideoFrameTimes,
	frameExposureCenterUs,
	hasInsvExposureClock,
	initializeVideoFrameTimes,
	resolveFrameExposureTiming,
} from "../../../../packages/media-telemetry/src/frame-times";
/**
 * Bun test preload: stubs `rimecut-wasm` so tests don't need the
 * wasm-pack bundler glue (which fails outside a bundler).
 *
 * Only the functions actually consumed by app code are stubbed here.
 * GPU/compositor functions throw — they should never be reached in
 * unit tests.
 */
import { mock } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
	deriveTelemetryChannels,
	quatToYawDeg,
	sampleChannel,
} from "../../../../packages/media-telemetry/src/channels";
import {
	getGpsMetadata,
	getGyroMetadata,
	getGyroSyncDefaults,
	getNativeMediaFramePolicy,
	getNativeTrackIdentity,
	initializeNativeMediaPolicy,
} from "../../../../packages/media-telemetry/src/native-media-policy";
import type * as CoreWasm from "../../../../rust/wasm/pkg/rimecut_wasm";
import { decodeTelemetryTransport } from "../../../../packages/media-telemetry/src/transport";

/** Bindings added by `rust/wasm/src/native_media_policy.rs`. */
type NativePolicyBindings = {
	nativeMediaFramePolicyJson: (request: string) => string | undefined;
	nativeVideoTrackIdentityJson: (request: string) => string | undefined;
};

let movementWasm: typeof CoreWasm | undefined;
function getMovementWasm(): typeof CoreWasm {
	if (movementWasm) return movementWasm;
	const base = new URL("../../../../rust/wasm/pkg/", import.meta.url);
	const require = createRequire(import.meta.url);
	const wasmModule = new WebAssembly.Module(
		readFileSync(new URL("rimecut_wasm_bg.wasm", base)),
	);
	const imports: WebAssembly.Imports = {};
	for (const { module: name } of WebAssembly.Module.imports(wasmModule)) {
		imports[name] ??= require(fileURLToPath(new URL(name, base)));
	}
	const glue = require(fileURLToPath(new URL("rimecut_wasm_bg.js", base)));
	const instance = new WebAssembly.Instance(wasmModule, imports);
	glue.__wbg_set_wasm(instance.exports);
	(instance.exports.__wbindgen_start as () => void)();
	movementWasm = glue as typeof CoreWasm;
	return movementWasm;
}

const TPS = 120_000;

const wasmStub = () => ({
	encodeVideoFrameTimesJson: (times: Float64Array) =>
		getMovementWasm().encodeVideoFrameTimesJson(times),
	decodeVideoFrameTimes: (encoding: string, count: number, data: string) =>
		getMovementWasm().decodeVideoFrameTimes(encoding, count, data),
	copyVideoFrameTimes: (times: Float64Array) =>
		getMovementWasm().copyVideoFrameTimes(times),
	matchFrameExposureCenters: (
		...args: Parameters<typeof CoreWasm.matchFrameExposureCenters>
	) => getMovementWasm().matchFrameExposureCenters(...args),
	isEquirectangularMp4Movie: (
		...args: Parameters<typeof CoreWasm.isEquirectangularMp4Movie>
	) => getMovementWasm().isEquirectangularMp4Movie(...args),
	panoramaOpticalSeamNormal: (
		...args: Parameters<typeof CoreWasm.panoramaOpticalSeamNormal>
	) => getMovementWasm().panoramaOpticalSeamNormal(...args),
	evaluateMovement: (...args: Parameters<typeof CoreWasm.evaluateMovement>) =>
		getMovementWasm().evaluateMovement(...args),
	sphereCameraMetrics: (
		...args: Parameters<typeof CoreWasm.sphereCameraMetrics>
	) => getMovementWasm().sphereCameraMetrics(...args),
	clampSphereCamera: (...args: Parameters<typeof CoreWasm.clampSphereCamera>) =>
		getMovementWasm().clampSphereCamera(...args),
	zoomSphereCamera: (...args: Parameters<typeof CoreWasm.zoomSphereCamera>) =>
		getMovementWasm().zoomSphereCamera(...args),
	bundledTextFontBytes: () => getMovementWasm().bundledTextFontBytes(),
	buildSceneFrameJson: (request: string) =>
		getMovementWasm().buildSceneFrameJson(request),
	resolveSceneFrameMetadataJson: (request: string) =>
		getMovementWasm().resolveSceneFrameMetadataJson(request),
	TextureRecipeRasterizer: class {
		private readonly inner;
		constructor(bytes: Uint8Array) {
			this.inner = new (getMovementWasm().TextureRecipeRasterizer)(bytes);
		}
		rasterizeJson(recipe: string): Uint8Array {
			return this.inner.rasterizeJson(recipe);
		}
		rasterizeMaskJson(
			recipe: string,
			rgba: Uint8Array,
			width: number,
			height: number,
		): Uint8Array {
			return this.inner.rasterizeMaskJson(recipe, rgba, width, height);
		}
		free(): void {
			this.inner.free();
		}
	},
	ExportJobController: class {
		private readonly inner;
		constructor(request: string, document: string) {
			this.inner = new (getMovementWasm().ExportJobController)(
				request,
				document,
			);
		}
		nextActionJson(): string {
			return this.inner.nextActionJson();
		}
		acknowledgeJson(outcome: string): string {
			return this.inner.acknowledgeJson(outcome);
		}
		requestCancel(): string {
			return this.inner.requestCancel();
		}
		snapshotJson(): string {
			return this.inner.snapshotJson();
		}
		free(): void {
			this.inner.free();
		}
	},
	resolveSceneStateJson: (
		...args: Parameters<typeof CoreWasm.resolveSceneStateJson>
	) => getMovementWasm().resolveSceneStateJson(...args),
	buildResizeMembersJson: (request: string) =>
		getMovementWasm().buildResizeMembersJson(request),
	computeGroupResizeJson: (request: string) =>
		getMovementWasm().computeGroupResizeJson(request),
	buildExportPlanJson: (request: string) =>
		getMovementWasm().buildExportPlanJson(request),
	resolveExportBitrateJson: (request: string) =>
		getMovementWasm().resolveExportBitrateJson(request),
	resolveExportDimensionsJson: (request: string) =>
		getMovementWasm().resolveExportDimensionsJson(request),
	resolveExportCodecJson: (format: string) =>
		getMovementWasm().resolveExportCodecJson(format),
	maskShapeGeometryJson: (request: string) =>
		getMovementWasm().maskShapeGeometryJson(request),
	parseLinearGradientJson: (css: string) =>
		getMovementWasm().parseLinearGradientJson(css),
	validateCubeLut: (data: Uint8Array) =>
		getMovementWasm().validateCubeLut(data),
	gyroSyncDefaultsJson: (name: string) =>
		getMovementWasm().gyroSyncDefaultsJson(name),
	// Rust owns the authored video occurrence inventory; bun tests call the
	// compiled wasm directly like the other movement bindings.
	collectSceneVideoInstancesJson: (payload: string) =>
		getMovementWasm().collectSceneVideoInstancesJson(payload),
	nativeMediaFramePolicyJson: (request: string) =>
		(
			getMovementWasm() as typeof CoreWasm & NativePolicyBindings
		).nativeMediaFramePolicyJson(request),
	nativeVideoTrackIdentityJson: (request: string) =>
		(
			getMovementWasm() as typeof CoreWasm & NativePolicyBindings
		).nativeVideoTrackIdentityJson(request),
	buildGyroMetadataJson: (request: string) =>
		getMovementWasm().buildGyroMetadataJson(request),
	buildGpsMetadataJson: (request: string) =>
		getMovementWasm().buildGpsMetadataJson(request),
	mediaTypeFromExtensionJson: (name: string) =>
		getMovementWasm().mediaTypeFromExtensionJson(name),
	cssFontStringJson: async (request: string) =>
		getMovementWasm().cssFontStringJson(request),
	textRecipeSupportsNativeJson: async (request: string) =>
		getMovementWasm().textRecipeSupportsNativeJson(request),
	executeTimelineEditJson: (document: string, command: string) =>
		getMovementWasm().executeTimelineEditJson(document, command),
	executeProjectTransactionJson: (document: string, payload: string) =>
		getMovementWasm().executeProjectTransactionJson(document, payload),
	migratePanoramaScenesJson: (text: string, aspect: number) =>
		getMovementWasm().migratePanoramaScenesJson(text, aspect),
	parseProjectFileJson: (text: string) =>
		getMovementWasm().parseProjectFileJson(text),
	serializeProjectFileJson: (document: string, includeLocators: boolean) =>
		getMovementWasm().serializeProjectFileJson(document, includeLocators),
	forkProjectDocumentJson: (document: string, identity: string) =>
		getMovementWasm().forkProjectDocumentJson(document, identity),
	reapplyProjectDocumentDeltaJson: (
		document: string,
		delta: string,
		direction: string,
	) =>
		getMovementWasm().reapplyProjectDocumentDeltaJson(
			document,
			delta,
			direction,
		),
	alphaOutlineSegments: (
		...args: Parameters<typeof CoreWasm.alphaOutlineSegments>
	) => getMovementWasm().alphaOutlineSegments(...args),
	outputCameraDirection: (
		...args: Parameters<typeof CoreWasm.outputCameraDirection>
	) => getMovementWasm().outputCameraDirection(...args),
	outputCameraPoint: (...args: Parameters<typeof CoreWasm.outputCameraPoint>) =>
		getMovementWasm().outputCameraPoint(...args),
	outputCameraCoverage: (
		...args: Parameters<typeof CoreWasm.outputCameraCoverage>
	) => getMovementWasm().outputCameraCoverage(...args),
	avmTrackingViewDirection: (
		...args: Parameters<typeof CoreWasm.avmTrackingViewDirection>
	) => getMovementWasm().avmTrackingViewDirection(...args),
	outputViewDirection: (
		...args: Parameters<typeof CoreWasm.outputViewDirection>
	) => getMovementWasm().outputViewDirection(...args),
	panoramaDragPose: (...args: Parameters<typeof CoreWasm.panoramaDragPose>) =>
		getMovementWasm().panoramaDragPose(...args),
	panoramaAlignPose: (...args: Parameters<typeof CoreWasm.panoramaAlignPose>) =>
		getMovementWasm().panoramaAlignPose(...args),
	setMovementFovEndpoints: (
		args: Parameters<typeof CoreWasm.setMovementFovEndpoints>[0],
	) => getMovementWasm().setMovementFovEndpoints(args),
	prepareMovementSplit: (
		args: Parameters<typeof CoreWasm.prepareMovementSplit>[0],
	) => getMovementWasm().prepareMovementSplit(args),
	compileMovementTrack: (
		args: Parameters<typeof CoreWasm.compileMovementTrack>[0],
	) => getMovementWasm().compileMovementTrack(args),
	evaluateCompiledMovement: (
		args: Parameters<typeof CoreWasm.evaluateCompiledMovement>[0],
	) => getMovementWasm().evaluateCompiledMovement(args),
	evaluateCompiledDiscreteMovement: (
		args: Parameters<typeof CoreWasm.evaluateCompiledDiscreteMovement>[0],
	) => getMovementWasm().evaluateCompiledDiscreteMovement(args),
	releaseCompiledMovementTrack: (
		args: Parameters<typeof CoreWasm.releaseCompiledMovementTrack>[0],
	) => getMovementWasm().releaseCompiledMovementTrack(args),
	sampleCubicBezierWasm: (
		args: Parameters<typeof CoreWasm.sampleCubicBezierWasm>[0],
	) => getMovementWasm().sampleCubicBezierWasm(args),
	compileRetimeMapping: (
		args: Parameters<typeof CoreWasm.compileRetimeMapping>[0],
	) => getMovementWasm().compileRetimeMapping(args),
	evaluateCompiledRetimeSource: (
		args: Parameters<typeof CoreWasm.evaluateCompiledRetimeSource>[0],
	) => getMovementWasm().evaluateCompiledRetimeSource(args),
	evaluateCompiledRetimeClip: (
		args: Parameters<typeof CoreWasm.evaluateCompiledRetimeClip>[0],
	) => getMovementWasm().evaluateCompiledRetimeClip(args),
	evaluateCompiledRetimeRate: (
		args: Parameters<typeof CoreWasm.evaluateCompiledRetimeRate>[0],
	) => getMovementWasm().evaluateCompiledRetimeRate(args),
	evaluateCompiledRetimeRateAtSource: (
		args: Parameters<typeof CoreWasm.evaluateCompiledRetimeRateAtSource>[0],
	) => getMovementWasm().evaluateCompiledRetimeRateAtSource(args),
	evaluateCompiledRetimeDuration: (
		args: Parameters<typeof CoreWasm.evaluateCompiledRetimeDuration>[0],
	) => getMovementWasm().evaluateCompiledRetimeDuration(args),
	getSourceTimesAtClipTimes: (
		args: Parameters<typeof CoreWasm.getSourceTimesAtClipTimes>[0],
	) => getMovementWasm().getSourceTimesAtClipTimes(args),
	releaseCompiledRetime: (
		args: Parameters<typeof CoreWasm.releaseCompiledRetime>[0],
	) => getMovementWasm().releaseCompiledRetime(args),
	TICKS_PER_SECOND: () => TPS,

	mediaTimeFromSeconds: ({ seconds }: { seconds: number }) => {
		if (!Number.isFinite(seconds)) return undefined;
		return Math.round(seconds * TPS);
	},

	mediaTimeToSeconds: ({ time }: { time: number }) => time / TPS,

	roundToFrame: ({
		time,
		rate,
	}: {
		time: number;
		rate: { numerator: number; denominator: number };
	}) => {
		const ticksPerFrame = (TPS * rate.denominator) / rate.numerator;
		return Math.round(time / ticksPerFrame) * ticksPerFrame;
	},

	snappedSeekTime: ({
		time,
		duration,
		rate,
	}: {
		time: number;
		duration: number;
		rate: { numerator: number; denominator: number };
	}) => {
		const ticksPerFrame = (TPS * rate.denominator) / rate.numerator;
		const snapped = Math.round(time / ticksPerFrame) * ticksPerFrame;
		return Math.min(snapped, duration);
	},

	lastFrameTime: (args: Parameters<typeof CoreWasm.lastFrameTime>[0]) =>
		getMovementWasm().lastFrameTime(args),

	parseTimecode: () => undefined,
	floorToFrame: ({
		time,
		rate,
	}: {
		time: number;
		rate: { numerator: number; denominator: number };
	}) => {
		const ticksPerFrame = (TPS * rate.denominator) / rate.numerator;
		return Math.floor(time / ticksPerFrame) * ticksPerFrame;
	},
	formatTimecode: () => undefined,
	isFrameAligned: () => true,
	mediaTimeAdd: ({ lhs, rhs }: { lhs: number; rhs: number }) => lhs + rhs,
	mediaTimeSub: ({ lhs, rhs }: { lhs: number; rhs: number }) => lhs - rhs,
	mediaTimeMax: ({ lhs, rhs }: { lhs: number; rhs: number }) =>
		Math.max(lhs, rhs),
	mediaTimeMin: ({ lhs, rhs }: { lhs: number; rhs: number }) =>
		Math.min(lhs, rhs),
	mediaTimeClamp: ({
		time,
		min,
		max,
	}: {
		time: number;
		min: number;
		max: number;
	}) => Math.max(min, Math.min(max, time)),
	mediaTimeFromFrame: () => undefined,
	mediaTimeToFrame: () => undefined,
	guessTimecodeFormat: () => undefined,

	// GPU functions. A compositor session must be creatable because prepare and
	// readback initialize it; frame rendering, texture upload and shader
	// compilation stay unavailable so unit tests cannot silently claim GPU work.
	initCompositor: () => undefined,
	initCompositorOffscreen: () => undefined,
	supportsExportFrameSurface: () => false,
	renderExportFrame: () => {
		throw new Error("WASM mock: renderExportFrame not available in tests");
	},
	releaseExportFrame: () => undefined,
	resetExportFrameSurface: () => undefined,
	initializeGpu: () => {
		throw new Error("WASM mock: initializeGpu not available in tests");
	},
	renderFrame: () => {
		throw new Error("WASM mock: renderFrame not available in tests");
	},
	renderIndependentFrame: () => {
		throw new Error("WASM mock: renderIndependentFrame not available in tests");
	},
	applyEffectPasses: () => {
		throw new Error("WASM mock: applyEffectPasses not available in tests");
	},
	applyMaskFeather: () => {
		throw new Error("WASM mock: applyMaskFeather not available in tests");
	},
	getCompositorCanvas: () =>
		({ width: 0, height: 0 }) as unknown as HTMLCanvasElement,
	resizeCompositor: () => undefined,
	uploadVideoFrameTexture: () => {
		throw new Error(
			"WASM mock: uploadVideoFrameTexture not available in tests",
		);
	},
	uploadTexture: () => {
		throw new Error("WASM mock: uploadTexture not available in tests");
	},
	releaseTexture: () => {
		throw new Error("WASM mock: releaseTexture not available in tests");
	},
	registerPluginShader: () => {
		throw new Error("WASM mock: registerPluginShader not available in tests");
	},
	resetProgramResources: () => undefined,
	releaseCompositor: () => undefined,
	releaseScopeTap: () => undefined,
	getLastFrameProfile: () => [],

	// Telemetry parsing — return null/false so plugin dedupe / detection
	// tests can drive extractTelemetry without a real WASM instance.
	parseTelemetry: (_bytes: Uint8Array) => null,
	probeTelemetry: (_header: Uint8Array) => false,

	// Optional spatial-audio plugin symbols. Stubs are silent identity writers
	// so plugin tests do not require a real WASM blob.
	PanoramaAudioDecoder: class {
		constructor(
			_convention: number,
			_outputLayout: number,
			_sampleRate: number,
		) {
			void _convention;
			void _outputLayout;
			void _sampleRate;
		}
		render(
			_inputPlanar: Float32Array,
			outputPlanar: Float32Array,
			frames: number,
			_pose: unknown,
		): void {
			outputPlanar.fill(0, 0, frames * 2);
		}
		render_with_keyframes(
			_inputPlanar: Float32Array,
			outputPlanar: Float32Array,
			frames: number,
			_keyframes: Float32Array,
		): void {
			outputPlanar.fill(0, 0, frames * 2);
		}
		render_from_audiodata_planes(
			_planeW: Float32Array,
			_planeY: Float32Array,
			_planeZ: Float32Array,
			_planeX: Float32Array,
			outputL: Float32Array,
			outputR: Float32Array,
			_frames: number,
			_keyframes: Float32Array,
		): void {
			outputL.fill(0);
			outputR.fill(0);
		}
		reset_stream(): void {}
		set_stream_keyframes(_keyframes: Float32Array): void {}
		push_planar_chunk(
			_planeW: Float32Array,
			_planeY: Float32Array,
			_planeZ: Float32Array,
			_planeX: Float32Array,
			outputL: Float32Array,
			outputR: Float32Array,
			_frames: number,
		): void {
			outputL.fill(0);
			outputR.fill(0);
		}
		debug_report(_pose: unknown): string {
			return "[wasm-mock] PanoramaAudioDecoder.debug_report is a no-op in tests";
		}
		last_chunk_line(): string {
			return "";
		}
		stream_cursor_samples(): bigint {
			return BigInt(0);
		}
		free(): void {}
	},
	SpatialAudioPose: class {
		constructor(_yawRad: number, _pitchRad: number, _rollRad: number) {
			void _yawRad;
			void _pitchRad;
			void _rollRad;
		}
		free(): void {}
	},
	// Streaming polyphase FIR resampler. Identity-pass semantics: `process`
	// copies input to output and returns the input length; `drain_tail`
	// yields zero frames.
	PanoramaResampler4: class {
		constructor(
			private srcRate: number,
			private dstRate: number,
		) {}
		is_identity(): boolean {
			return this.srcRate === this.dstRate;
		}
		max_output_frames(inputFrames: number): number {
			return inputFrames + 2;
		}
		reset(): void {}
		process(
			planeW: Float32Array,
			planeY: Float32Array,
			planeZ: Float32Array,
			planeX: Float32Array,
			outW: Float32Array,
			outY: Float32Array,
			outZ: Float32Array,
			outX: Float32Array,
		): number {
			const n = Math.min(planeW.length, outW.length);
			outW.set(planeW.subarray(0, n));
			outY.set(planeY.subarray(0, n));
			outZ.set(planeZ.subarray(0, n));
			outX.set(planeX.subarray(0, n));
			return n;
		}
		drain_tail(
			_outW: Float32Array,
			_outY: Float32Array,
			_outZ: Float32Array,
			_outX: Float32Array,
		): number {
			return 0;
		}
		free(): void {}
	},
});

/** Workspace source roots that resolve `rimecut-wasm` through their own graph. */
const WASM_RESOLUTION_DIRS = [
	"../",
	"../../../tauri/src/shims/",
	"../../../../packages/media-telemetry/src/",
	"../../../../packages/api/__tests__/",
	"../../../../packages/plugin-panorama/src/",
	"../../../../packages/provider-panorama-direct/src/",
] as const;

/**
 * Registers the stub for the bare specifier and for every workspace graph
 * that resolves `rimecut-wasm` through its own nested `node_modules`. bun
 * keys module mocks by resolved path, so a bare registration only covers the
 * preload's own graph: apps/tauri and the packages each have a nested copy
 * whose real wasm-pack glue cannot instantiate outside a bundler. Without
 * these path registrations every policy/telemetry import that crosses the
 * package boundary would load that broken glue.
 *
 * Exported so tests that must override the module (GPU compositor doubles)
 * can reinstall the real-backed stub instead of leaking partial exports to
 * later files.
 */
export function installRimecutWasmMock(): void {
	mock.module("rimecut-wasm", wasmStub);
	for (const dir of WASM_RESOLUTION_DIRS) {
		try {
			const entry = Bun.resolveSync(
				"rimecut-wasm",
				fileURLToPath(new URL(dir, import.meta.url)),
			);
			mock.module(entry, wasmStub);
		} catch {
			// This workspace is not installed in the current environment.
		}
	}
}
installRimecutWasmMock();

/**
 * Gyro pose-session tests run the real stabilizer WASM through
 * `@rimecut/gyro-engine-wasm`; its engine loads IMU samples from
 * media-telemetry's IndexedDB storage, which does not exist under bun.
 * Registered here (preload runs before every test file's imports) so the
 * module hook cannot lose to static-import resolution order in multi-file
 * runs.
 */
mock.module("@rimecut/media-telemetry", () => {
	const samples = [
		{ timestamp_us: 0, gyro: [0, 0.1, 0], accel: [0, 0, 1] },
		{ timestamp_us: 5000, gyro: [0, 0.1, 0], accel: [0, 0, 1] },
		{ timestamp_us: 10000, gyro: [0, 0.1, 0], accel: [0, 0, 1] },
		{ timestamp_us: 15000, gyro: [0, 0.1, 0], accel: [0, 0, 1] },
	];
	const noop = async () => undefined;
	return {
		loadImuSamples: async () => samples,
		loadExposureTrack: async () => null,
		loadStabilizationTargets: async () => null,
		loadQuaternions: async () => [],
		loadCurrentOrientations: async () => [],
		loadTelemetryMeta: noop,
		storeTelemetry: noop,
		storeTelemetryTransport: noop,
		decodeTelemetryTransport,
		encodeVideoFrameTimes,
		decodeVideoFrameTimes,
		frameExposureCenterUs,
		hasInsvExposureClock,
		initializeVideoFrameTimes,
		resolveFrameExposureTiming,
		deleteTelemetry: noop,
		loadGpsTrack: async () => [],
		findLensPreset: () => undefined,
		registerLensPresets: () => {},
		findStitchProfile: () => undefined,
		registerStitchProfiles: () => {},
		extractTelemetry: async () => null,
		// Native policy getters run against the wasm stub above; the Rust
		// module owns their results, so pass the real implementations through.
		initializeNativeMediaPolicy,
		getNativeMediaFramePolicy,
		getNativeTrackIdentity,
		getGyroSyncDefaults,
		getGyroMetadata,
		getGpsMetadata,
		// Pure functions are not IndexedDB-dependent: pass the real
		// implementations through so gauge channel tests keep coverage.
		deriveTelemetryChannels,
		quatToYawDeg,
		sampleChannel,
	};
});
