import {
	SPEC_MAX_ENCODE_DIMENSIONS,
	type CodecBackendPreference,
	type CodecExecutionBinding,
	type CodecName,
	type CodecRouterSnapshot,
} from "@rimecut/api";
import type { ExportFormat, ExportQuality } from "./index";
import { buildExportVideoEncoderConfig, getExportVideoCodec } from "./encoder";
import type { FrameRate } from "rimecut-wasm";
import { featureRegistry } from "@/lib/plugins/registry";

export type ExportWebFallbackReason =
	| "encoder-unavailable"
	| "audio-mux-unsupported"
	| "codec-unsupported"
	| "dimensions-exceeded";

export interface ExportJobBackendResolution {
	/** Effective backend submitted in `encoderConfig.backend`, or undefined if unselected. */
	readonly backend: CodecBackendPreference | undefined;
	/**
	 * Non-null when the globally selected non-Web backend cannot satisfy this
	 * export job's encoding requirements and the job falls back to `"web"`
	 * without changing the global codec setting.
	 */
	readonly fallbackReason: ExportWebFallbackReason | null;
	/** The globally selected backend before per-job fallback. */
	readonly globalBackend: CodecBackendPreference | null;
}

export type ExportEncoderAvailability =
	| { status: "checking" }
	| {
			status: "available";
			backend: CodecBackendPreference;
			fallbackReason: ExportWebFallbackReason | null;
	  }
	| { status: "unsupported"; reason: "unavailable" | "probe-failed" };

interface ProbeExportEncoderParams {
	format: ExportFormat;
	quality: ExportQuality;
	width: number;
	height: number;
	fps: FrameRate;
	includeAudio?: boolean;
}

export function resolveExportJobBackend({
	snapshot,
	backendBinding,
	format,
	width,
	height,
	includeAudio = false,
	explicitBackend,
}: {
	readonly snapshot: CodecRouterSnapshot;
	readonly backendBinding?: CodecExecutionBinding;
	readonly format: ExportFormat;
	readonly width: number;
	readonly height: number;
	readonly includeAudio?: boolean;
	readonly explicitBackend?: CodecBackendPreference;
}): ExportJobBackendResolution {
	if (explicitBackend !== undefined) {
		return {
			backend: explicitBackend,
			fallbackReason: null,
			globalBackend: snapshot.selected,
		};
	}
	if (snapshot.selected === null) {
		return {
			backend: undefined,
			fallbackReason: null,
			globalBackend: null,
		};
	}
	if (snapshot.selected === "web" || backendBinding === "web") {
		return {
			backend: snapshot.selected,
			fallbackReason: null,
			globalBackend: snapshot.selected,
		};
	}
	const capabilities = snapshot.capabilities?.encode;
	if (!capabilities?.available) {
		return {
			backend: "web",
			fallbackReason: "encoder-unavailable",
			globalBackend: snapshot.selected,
		};
	}
	if (includeAudio && !capabilities.audioMux) {
		return {
			backend: "web",
			fallbackReason: "audio-mux-unsupported",
			globalBackend: snapshot.selected,
		};
	}
	// Native capabilities use codec plugin names (`h264`/`hevc`); the
	// container->codec mapping itself is resolved by the shared encoder policy.
	const codec: CodecName =
		getExportVideoCodec(format) === "hevc" ? "hevc" : "h264";
	if (
		!capabilities.containers.includes("mp4") ||
		!capabilities.codecs.includes(codec)
	) {
		return {
			backend: "web",
			fallbackReason: "codec-unsupported",
			globalBackend: snapshot.selected,
		};
	}
	const limit =
		capabilities.maxDimensions?.[codec] ?? SPEC_MAX_ENCODE_DIMENSIONS[codec];
	if (width > limit.width || height > limit.height) {
		return {
			backend: "web",
			fallbackReason: "dimensions-exceeded",
			globalBackend: snapshot.selected,
		};
	}
	return {
		backend: snapshot.selected,
		fallbackReason: null,
		globalBackend: snapshot.selected,
	};
}

export async function probeExportEncoder({
	format,
	quality,
	width,
	height,
	fps,
	includeAudio = false,
}: ProbeExportEncoderParams): Promise<ExportEncoderAvailability> {
	const router = featureRegistry.getCodecBackendRouter();
	const snapshot = router.getSnapshot();
	if (snapshot.terminalError !== null) {
		return { status: "unsupported", reason: "unavailable" };
	}
	if (snapshot.selected === null && snapshot.configured !== "web") {
		return { status: "unsupported", reason: "unavailable" };
	}

	const activeBackend = snapshot.selected
		? router.get(snapshot.selected)
		: undefined;
	const resolution = resolveExportJobBackend({
		snapshot,
		backendBinding: activeBackend?.binding,
		format,
		width,
		height,
		includeAudio,
	});
	if (
		resolution.backend !== undefined &&
		resolution.backend !== "web" &&
		activeBackend?.binding !== "web" &&
		resolution.fallbackReason === null
	) {
		return {
			status: "available",
			backend: resolution.backend,
			fallbackReason: null,
		};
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
			? {
					status: "available",
					backend: "web",
					fallbackReason: resolution.fallbackReason,
				}
			: { status: "unsupported", reason: "unavailable" };
	} catch {
		return { status: "unsupported", reason: "probe-failed" };
	}
}
