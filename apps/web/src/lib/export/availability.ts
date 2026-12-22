import { SPEC_MAX_ENCODE_DIMENSIONS, type CodecName } from "@rimecut/api";
import type { ExportFormat, ExportQuality } from "./index";
import { buildExportVideoEncoderConfig, getExportVideoCodec } from "./encoder";
import type { FrameRate } from "rimecut-wasm";
import { featureRegistry } from "@/lib/plugins/registry";

export type ExportEncoderAvailability =
	| { status: "checking" }
	| { status: "available" }
	| { status: "unsupported"; reason: "unavailable" | "probe-failed" };

interface ProbeExportEncoderParams {
	format: ExportFormat;
	quality: ExportQuality;
	width: number;
	height: number;
	fps: FrameRate;
	includeAudio?: boolean;
}

export async function probeExportEncoder({
	format,
	quality,
	width,
	height,
	fps,
	includeAudio = false,
}: ProbeExportEncoderParams): Promise<ExportEncoderAvailability> {
	const encodeState = featureRegistry
		.getCodecBackendRouter()
		.getSnapshot().encode;
	if (encodeState.configured === "native") {
		const capabilities = encodeState.capabilities?.encode;
		if (encodeState.selected !== "native" || !capabilities?.available) {
			return { status: "unsupported", reason: "unavailable" };
		}
		// When audio is requested on a native backend that does not mux audio
		// (e.g. Android MediaCodec), export falls back to the public WebCodecs
		// pipeline, so probe the WebCodecs encoder that will actually run.
		if (!includeAudio || capabilities.audioMux) {
			// Native capabilities use codec plugin names (`h264`/`hevc`); the
			// container→codec mapping itself is resolved by the shared encoder
			// policy.
			const codec: CodecName =
				getExportVideoCodec(format) === "hevc" ? "hevc" : "h264";
			if (
				!capabilities.containers.includes("mp4") ||
				!capabilities.codecs.includes(codec)
			) {
				return { status: "unsupported", reason: "unavailable" };
			}
			const limit =
				capabilities.maxDimensions?.[codec] ??
				SPEC_MAX_ENCODE_DIMENSIONS[codec];
			return width <= limit.width && height <= limit.height
				? { status: "available" }
				: { status: "unsupported", reason: "unavailable" };
		}
	}

	if (typeof VideoEncoder === "undefined") {
		return { status: "unsupported", reason: "unavailable" };
	}

	try {
		const result = await VideoEncoder.isConfigSupported(
			buildExportVideoEncoderConfig({
				format,
				quality,
				width,
				height,
				fps,
			}),
		);
		return result.supported
			? { status: "available" }
			: { status: "unsupported", reason: "unavailable" };
	} catch {
		return { status: "unsupported", reason: "probe-failed" };
	}
}
