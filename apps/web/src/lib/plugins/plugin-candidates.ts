import type { PluginCandidate } from "./loader";
import { resolveTrackingWasmAsset as resolveTrackingAsset } from "@/lib/tracking/tracking-assets";

const GYRO_STABILIZER_WASM_URL = new URL(
	"../../../../../packages/plugin-gyro-stabilizer/dist/gyro_stabilizer_bg.wasm",
	import.meta.url,
).href;
const PANORAMA_AUDIO_WASM_URL = new URL(
	"../../../../../packages/plugin-panorama/dist/panorama_audio_bg.wasm",
	import.meta.url,
).href;

function resolveGyroStabilizerAsset(relativePath: string): string {
	if (relativePath !== "dist/gyro_stabilizer_bg.wasm") {
		throw new Error(`Unknown gyro-stabilizer asset: ${relativePath}`);
	}
	return GYRO_STABILIZER_WASM_URL;
}

function resolvePanoramaAsset(relativePath: string): string {
	if (relativePath !== "dist/panorama_audio_bg.wasm") {
		throw new Error(`Unknown panorama asset: ${relativePath}`);
	}
	return PANORAMA_AUDIO_WASM_URL;
}

export const PLUGIN_CANDIDATES: readonly PluginCandidate[] = [
	{
		manifest: {
			id: "org.rimecut.gyro",
			type: "pipeline",
			apiVersion: "^0.5.0",
			provides: [
				{
					capability: "compute.gyro.fusion/v1",
					priority: "fallback",
				},
				{
					capability: "compute.gyro.filter/v1",
					priority: "fallback",
				},
			],
		},
		load: async () => (await import("@rimecut/provider-gyro")).default,
		loadWorker: async () => (await import("@rimecut/provider-gyro")).default,
		source: "workspace:@rimecut/provider-gyro",
	},
	{
		manifest: {
			id: "gyro-stabilizer",
			type: "composite",
			apiVersion: "^0.5.0",
			requiresCapabilities: [
				"compute.gyro.fusion/v1",
				"compute.gyro.filter/v1",
			],
			provides: [{ capability: "feature.video.stabilization/v1" }],
			wasm: [
				{
					id: "compute",
					binary: "dist/gyro_stabilizer_bg.wasm",
					simd: true,
				},
			],
		},
		load: async () => (await import("@rimecut/plugin-gyro-stabilizer")).default,
		// Use the same module instance as the Worker frame-evaluation path.
		loadWorker: async () =>
			(await import("@rimecut/plugin-gyro-stabilizer/runtime")).default,
		source: "workspace:@rimecut/plugin-gyro-stabilizer",
		resolveAsset: resolveGyroStabilizerAsset,
	},
	{
		manifest: {
			id: "org.rimecut.panorama-direct",
			type: "pipeline",
			apiVersion: "^0.5.0",
			provides: [
				{ capability: "compute.panorama.stitch/v1", priority: "fallback" },
			],
		},
		load: async () =>
			(await import("@rimecut/provider-panorama-direct")).default,
		// Stateless projection passes run unchanged in the render Worker.
		loadWorker: async () =>
			(await import("@rimecut/provider-panorama-direct")).default,
		source: "workspace:@rimecut/provider-panorama-direct",
	},
	{
		manifest: {
			id: "panorama",
			type: "composite",
			apiVersion: "^0.5.0",
			provides: [{ capability: "render.frame.compositor/v1" }],
			requiresCapabilities: ["compute.panorama.stitch/v1"],
			wasm: [
				{ id: "audio", binary: "dist/panorama_audio_bg.wasm", simd: true },
			],
		},
		load: async () => (await import("@rimecut/plugin-panorama")).default,
		// Worker plugin registry loads the React-free runtime facet only.
		loadWorker: async () =>
			(await import("@rimecut/plugin-panorama/runtime")).default,
		source: "workspace:@rimecut/plugin-panorama",
		resolveAsset: resolvePanoramaAsset,
	},
	{
		manifest: {
			id: "org.rimecut.tracking",
			type: "pipeline",
			apiVersion: "^0.5.0",
			provides: [
				{ capability: "compute.tracking.track/v1", priority: "fallback" },
			],
		},
		load: async () => (await import("@rimecut/provider-tracking")).default,
		source: "workspace:@rimecut/provider-tracking",
	},
	{
		manifest: {
			id: "org.rimecut.rimeflow-webonnx-base",
			type: "pipeline",
			apiVersion: "^0.5.0",
			platforms: ["web", "macos", "windows", "linux", "ios", "android"],
			provides: [
				{ capability: "runtime.nn.inference/v1", priority: "fallback" },
				{ capability: "runtime.nn.inference/v2", priority: "fallback" },
			],
		},
		load: async () =>
			(await import("@rimecut/provider-rimeflow-webonnx-base")).default,
		source: "workspace:@rimecut/provider-rimeflow-webonnx-base",
	},
	{
		manifest: {
			id: "org.rimecut.tracking-yolov8n",
			type: "pipeline",
			apiVersion: "^0.5.0",
			platforms: ["web", "macos", "windows", "linux", "ios", "android"],
			requiresCapabilities: ["runtime.nn.inference/v1"],
			provides: [
				{ capability: "compute.tracking.detect/v1" },
				{ capability: "compute.tracking.track/v1" },
			],
		},
		load: async () =>
			(await import("@rimecut/provider-tracking-yolov8n")).default,
		source: "workspace:@rimecut/provider-tracking-yolov8n",
	},
	{
		manifest: {
			id: "tracking",
			type: "content",
			apiVersion: "^0.5.0",
			requiresCapabilities: ["compute.tracking.track/v1"],
			wasm: [
				{
					id: "tracking",
					binary: "dist/rimeflow_tracking_bg.wasm",
					simd: true,
				},
			],
		},
		load: async () => (await import("@rimecut/plugin-tracking")).default,
		source: "workspace:@rimecut/plugin-tracking",
		resolveAsset: resolveTrackingAsset,
	},
];
