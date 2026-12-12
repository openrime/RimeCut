import { getCurrentPlatform } from "@/lib/plugins/platform";
import { webGpuAdapterOptions } from "./webgpu-adapter-options";

export type WebGpuCapability = {
	available: boolean;
	vendor: string;
	adapter: string;
	backend: string;
};

export type WasmCapability = {
	available: boolean;
	simd: boolean;
	threads: boolean;
};

export type HwEncodeStatus = "hw" | "sw" | "unsupported";

export type WebCodecsCapability = {
	available: boolean;
	h264Decode: boolean;
	h265Decode: boolean;
	h264HwDecode: "yes" | "no" | "unknown";
	h265HwDecode: "yes" | "no" | "unknown";
	vp9Decode: boolean;
	av1Decode: boolean;
	h264Encode: HwEncodeStatus;
	h265Encode: HwEncodeStatus;
	vp9Encode: HwEncodeStatus;
	av1Encode: HwEncodeStatus;
};

export type CanvasCapability = {
	offscreenCanvas: boolean;
};

export type CapabilityResult = {
	webgpu: WebGpuCapability;
	wasm: WasmCapability;
	webcodecs: WebCodecsCapability;
	canvas: CanvasCapability;
	isWindows: boolean;
};

type GpuVendor = "nvidia" | "amd" | "intel" | "apple" | "unknown";

function classifyGpuVendor(vendor: string): GpuVendor {
	const v = vendor.toLowerCase();
	if (v.includes("nvidia")) return "nvidia";
	if (v.includes("amd") || v.includes("ati") || v.includes("radeon"))
		return "amd";
	if (v.includes("intel")) return "intel";
	if (v.includes("apple")) return "apple";
	return "unknown";
}

// Chrome WebCodecs HEVC HW decode: reliable on NVIDIA/Intel, silently
// falls back to software on AMD. Browser APIs (isConfigSupported,
// mediaCapabilities) report "supported" for both — they cannot
// distinguish HW from SW. GPU vendor is the only reliable heuristic.
function estimateHevcHwDecode(
	gpuVendor: GpuVendor,
	codecSupported: boolean,
): "yes" | "no" | "unknown" {
	if (!codecSupported) return "no";
	switch (gpuVendor) {
		case "nvidia":
		case "intel":
			return "yes";
		case "amd":
			return "no";
		case "apple":
			return "yes";
		default:
			return "unknown";
	}
}

function estimateH264HwDecode(
	gpuVendor: GpuVendor,
	codecSupported: boolean,
): "yes" | "no" | "unknown" {
	if (!codecSupported) return "no";
	if (gpuVendor === "unknown") return "unknown";
	return "yes";
}

async function detectWebGpu(): Promise<WebGpuCapability> {
	if (typeof navigator === "undefined" || !("gpu" in navigator)) {
		return { available: false, vendor: "", adapter: "", backend: "" };
	}
	try {
		const adapter = await navigator.gpu.requestAdapter(
			webGpuAdapterOptions(getCurrentPlatform()),
		);
		if (!adapter) {
			return { available: false, vendor: "", adapter: "", backend: "" };
		}
		const info = adapter.info;
		const adapterDesc = [info.vendor, info.architecture, info.device]
			.filter(Boolean)
			.join(" ");
		return {
			available: true,
			vendor: info.vendor || "",
			adapter: adapterDesc || "Unknown",
			backend: info.description || "",
		};
	} catch {
		return { available: false, vendor: "", adapter: "", backend: "" };
	}
}

function detectWasm(): WasmCapability {
	const available = typeof WebAssembly !== "undefined";
	if (!available) {
		return { available: false, simd: false, threads: false };
	}

	let simd = false;
	try {
		simd = WebAssembly.validate(
			new Uint8Array([
				0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10,
				1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
			]),
		);
	} catch {
		simd = false;
	}

	const threads = typeof SharedArrayBuffer !== "undefined";
	return { available, simd, threads };
}

async function checkVideoDecoderConfig(config: {
	codec: string;
	width: number;
	height: number;
}): Promise<boolean> {
	if (typeof VideoDecoder === "undefined") return false;
	try {
		const result = await VideoDecoder.isConfigSupported(
			config as VideoDecoderConfig,
		);
		return result.supported === true;
	} catch {
		return false;
	}
}

async function checkVideoEncoderHw(codec: string): Promise<HwEncodeStatus> {
	if (typeof VideoEncoder === "undefined") return "unsupported";
	const base = {
		codec,
		width: 1920,
		height: 1080,
		bitrate: 8_000_000,
		framerate: 30,
	};
	try {
		const hw = await VideoEncoder.isConfigSupported({
			...base,
			hardwareAcceleration: "prefer-hardware",
		} as VideoEncoderConfig);
		if (hw.supported) return "hw";
	} catch {
		// hw probe failed, fall through to sw check
	}
	try {
		const sw = await VideoEncoder.isConfigSupported({
			...base,
			hardwareAcceleration: "prefer-software",
		} as VideoEncoderConfig);
		if (sw.supported) return "sw";
	} catch {
		// sw probe also failed
	}
	return "unsupported";
}

async function detectWebCodecs(
	gpuVendor: GpuVendor,
): Promise<WebCodecsCapability> {
	if (typeof VideoDecoder === "undefined") {
		return {
			available: false,
			h264Decode: false,
			h265Decode: false,
			h264HwDecode: "no",
			h265HwDecode: "no",
			vp9Decode: false,
			av1Decode: false,
			h264Encode: "unsupported",
			h265Encode: "unsupported",
			vp9Encode: "unsupported",
			av1Encode: "unsupported",
		};
	}

	const [
		h264Decode,
		h265Decode,
		vp9Decode,
		av1Decode,
		h264Encode,
		h265Encode,
		vp9Encode,
		av1Encode,
	] = await Promise.all([
		checkVideoDecoderConfig({
			codec: "avc1.640033",
			width: 3840,
			height: 2160,
		}),
		checkVideoDecoderConfig({
			codec: "hev1.1.6.L186.80",
			width: 3840,
			height: 2160,
		}),
		checkVideoDecoderConfig({
			codec: "vp09.00.50.08",
			width: 3840,
			height: 2160,
		}),
		checkVideoDecoderConfig({
			codec: "av01.0.12M.08",
			width: 3840,
			height: 2160,
		}),
		checkVideoEncoderHw("avc1.640033"),
		checkVideoEncoderHw("hev1.1.6.L186.80"),
		checkVideoEncoderHw("vp09.00.50.08"),
		checkVideoEncoderHw("av01.0.12M.08"),
	]);

	return {
		available: true,
		h264Decode,
		h265Decode,
		h264HwDecode: estimateH264HwDecode(gpuVendor, h264Decode),
		h265HwDecode: estimateHevcHwDecode(gpuVendor, h265Decode),
		vp9Decode,
		av1Decode,
		h264Encode,
		h265Encode,
		vp9Encode,
		av1Encode,
	};
}

function detectCanvas(): CanvasCapability {
	let offscreenCanvas = false;
	try {
		offscreenCanvas = typeof OffscreenCanvas !== "undefined";
	} catch {
		offscreenCanvas = false;
	}
	return { offscreenCanvas };
}

export async function detectCapabilities(): Promise<CapabilityResult> {
	const webgpu = await detectWebGpu();
	const gpuVendor = classifyGpuVendor(webgpu.vendor);
	const webcodecs = await detectWebCodecs(gpuVendor);
	const isWindows =
		typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
	return {
		webgpu,
		wasm: detectWasm(),
		webcodecs,
		canvas: detectCanvas(),
		isWindows,
	};
}

export function getWarnings(cap: CapabilityResult): string[] {
	const warnings: string[] = [];
	if (!cap.webgpu.available) {
		warnings.push(
			"WebGPU is not available. GPU-accelerated compositing is disabled. Check chrome://gpu for details.",
		);
	}
	if (cap.webcodecs.available && !cap.webcodecs.h265Decode && !cap.isWindows) {
		warnings.push(
			"H.265 (HEVC) decode is not supported. HEVC video files cannot be previewed. Consider using H.264 or VP9 encoded files.",
		);
	} else if (cap.webcodecs.h265HwDecode === "no" && cap.webcodecs.h265Decode) {
		warnings.push(
			"H.265 (HEVC) 4K hardware decode is not available on this GPU. 4K HEVC preview will use software decode and may be slow. Switch to an NVIDIA/Intel GPU in Windows Graphics Settings, or use H.264/VP9 encoded files.",
		);
	} else if (
		cap.webcodecs.h265HwDecode === "unknown" &&
		cap.webcodecs.h265Decode
	) {
		warnings.push(
			"Cannot determine H.265 (HEVC) hardware decode support for this GPU. If 4K HEVC preview is slow, check chrome://gpu and verify your GPU supports HEVC decode.",
		);
	}
	if (!cap.webcodecs.available) {
		warnings.push(
			"WebCodecs API is not available. Video decode may fall back to slower methods.",
		);
	}
	if (!cap.wasm.simd) {
		warnings.push(
			"WebAssembly SIMD is not supported. WASM compositor performance will be degraded.",
		);
	}
	if (
		cap.webcodecs.available &&
		cap.webcodecs.h264Encode !== "hw" &&
		cap.webcodecs.h265Encode !== "hw"
	) {
		warnings.push(
			"No hardware-accelerated video encoder detected. Export will use software encoding, which is significantly slower. Ensure your GPU drivers are up to date.",
		);
	}
	return warnings;
}
