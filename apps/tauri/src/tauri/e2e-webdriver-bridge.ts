import {
	decodeTrackingRgbaBinaryV1,
	encodeTrackingRgbaBinaryV1,
} from "../shims/native-yolo-tracking-method";
import {
	getNativePluginStatus,
	invokeNative,
	invokeNativeBinary,
	type NativePluginStatus,
} from "./native-plugin";
import type { TrackingInitOutcome } from "./tracking-protocol";

const TRACKING_PLUGIN_ID = "tracking";
const TRACKING_INITIALIZE_COMMAND = "tracker_initialize_v2";
const TRACKING_BINARY_COMMAND = "tracker_detect_rgba_binary_v1";
const TRACKING_SMOKE_WIDTH = 64;
const TRACKING_SMOKE_HEIGHT = 64;

export interface TrackingSmokeResult {
	readonly status: NativePluginStatus;
	readonly outcome: TrackingInitOutcome;
	readonly inference: {
		readonly transport: "RFT1-binary-v1";
		readonly detectionCount: number;
		readonly frameBytes: number;
		readonly nonZeroBytes: number;
	};
}

export type TrackingSmokePlatform =
	| "android"
	| "windows"
	| "linux"
	| "macos"
	| "ios"
	| "web"
	| "unknown";

export interface TrackingSmokeInitializationDiagnostic {
	readonly code: string;
	readonly stage: string;
	readonly message: string;
	readonly backend: string;
	readonly platform: TrackingSmokePlatform;
}

export class TrackingSmokeInitializationError extends Error {
	readonly diagnostic: TrackingSmokeInitializationDiagnostic;

	constructor(
		outcome: Extract<TrackingInitOutcome, { kind: "useWebFallback" }>,
		platform: TrackingSmokePlatform,
	) {
		const diagnostic: TrackingSmokeInitializationDiagnostic = {
			code: outcome.failure.code,
			stage: outcome.failure.stage,
			message: outcome.failure.message,
			backend: outcome.failure.attemptedBackend,
			platform,
		};
		super(JSON.stringify(diagnostic));
		this.name = "TrackingSmokeInitializationError";
		this.diagnostic = diagnostic;
	}
}

export interface TrackingSmokeCommands {
	getStatus(pluginId: typeof TRACKING_PLUGIN_ID): Promise<NativePluginStatus>;
	invoke(
		pluginId: typeof TRACKING_PLUGIN_ID,
		command: typeof TRACKING_INITIALIZE_COMMAND,
	): Promise<TrackingInitOutcome>;
	invokeBinary(
		pluginId: typeof TRACKING_PLUGIN_ID,
		command: typeof TRACKING_BINARY_COMMAND,
		payload: Uint8Array,
	): Promise<Uint8Array>;
}

export interface RimeCutE2eWebdriverBridge {
	runTrackingSmoke(): Promise<TrackingSmokeResult>;
}

declare const __TAURI_PLATFORM__: string | undefined;

function detectTrackingSmokePlatform(): TrackingSmokePlatform {
	const platform =
		typeof __TAURI_PLATFORM__ === "string" ? __TAURI_PLATFORM__ : "unknown";
	const normalizedPlatform = platform === "darwin" ? "macos" : platform;
	return ["android", "windows", "linux", "macos", "ios", "web"].includes(
		normalizedPlatform,
	)
		? (normalizedPlatform as TrackingSmokePlatform)
		: "unknown";
}
const productionCommands: TrackingSmokeCommands = {
	getStatus: getNativePluginStatus,
	invoke: invokeNative,
	invokeBinary: invokeNativeBinary,
};

function createTrackingSmokeRgba(): Uint8Array {
	const rgba = new Uint8Array(TRACKING_SMOKE_WIDTH * TRACKING_SMOKE_HEIGHT * 4);
	for (
		let pixel = 0;
		pixel < TRACKING_SMOKE_WIDTH * TRACKING_SMOKE_HEIGHT;
		pixel += 1
	) {
		const offset = pixel * 4;
		const x = pixel % TRACKING_SMOKE_WIDTH;
		const y = Math.floor(pixel / TRACKING_SMOKE_WIDTH);
		rgba[offset] = (x * 4) & 0xff;
		rgba[offset + 1] = (y * 4) & 0xff;
		rgba[offset + 2] = ((x + y) * 2) & 0xff;
		rgba[offset + 3] = 0xff;
	}
	return rgba;
}

export function createRimeCutE2eWebdriverBridge(
	commands: TrackingSmokeCommands = productionCommands,
	platform: TrackingSmokePlatform | "darwin" = detectTrackingSmokePlatform(),
): RimeCutE2eWebdriverBridge {
	const normalizedPlatform = platform === "darwin" ? "macos" : platform;
	return Object.freeze({
		async runTrackingSmoke(): Promise<TrackingSmokeResult> {
			const status = await commands.getStatus(TRACKING_PLUGIN_ID);
			const outcome = await commands.invoke(
				TRACKING_PLUGIN_ID,
				TRACKING_INITIALIZE_COMMAND,
			);
			if (outcome.kind === "useWebFallback") {
				throw new TrackingSmokeInitializationError(outcome, normalizedPlatform);
			}
			const rgba = createTrackingSmokeRgba();
			const payload = encodeTrackingRgbaBinaryV1(
				{
					bytes: rgba,
					width: TRACKING_SMOKE_WIDTH,
					height: TRACKING_SMOKE_HEIGHT,
				},
				1.25,
			);
			const output = await commands.invokeBinary(
				TRACKING_PLUGIN_ID,
				TRACKING_BINARY_COMMAND,
				payload,
			);
			const detections = decodeTrackingRgbaBinaryV1(output);
			return {
				status,
				outcome,
				inference: {
					transport: "RFT1-binary-v1",
					detectionCount: detections.length,
					frameBytes: rgba.byteLength,
					nonZeroBytes: rgba.reduce(
						(count, value) => count + Number(value !== 0),
						0,
					),
				},
			};
		},
	});
}
declare global {
	interface Window {
		__RIMECUT_E2E_WEBDRIVER__?: RimeCutE2eWebdriverBridge;
	}
}

export function installRimeCutE2eWebdriverBridge(
	target: Window = window,
): void {
	Object.defineProperty(target, "__RIMECUT_E2E_WEBDRIVER__", {
		configurable: false,
		enumerable: false,
		writable: false,
		value: createRimeCutE2eWebdriverBridge(),
	});
}
