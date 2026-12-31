import type { CodecBackendPreference } from "@rimecut/api";
import type { PanoramaRenderPlacement } from "@rimecut/panorama-contract";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { featureRegistry } from "@/lib/plugins/registry";

export type PreviewSurfaceMode = "degraded" | "worker" | "main-gpu";

export function shouldUseLegacyPreviewRenderer({
	hasSession,
	isDegraded,
}: {
	readonly hasSession: boolean;
	readonly isDegraded: boolean;
}): boolean {
	return !hasSession && isDegraded;
}

export function shouldUseWorkerPreviewForScene({
	isWorkerSurfaceSession,
	decodeBackend,
	hasWorkerIncompatibleVisuals,
}: {
	readonly isWorkerSurfaceSession: boolean;
	readonly decodeBackend: CodecBackendPreference | null;
	readonly hasWorkerIncompatibleVisuals: boolean;
}): boolean {
	return (
		// The existing host compositor consumes native source textures directly.
		// WASM cannot import those handles; a full source-frame RGBA roundtrip
		// is unsuitable for realtime preview. Web retains its Worker surface.
		decodeBackend === "web" &&
		isWorkerSurfaceSession &&
		!hasWorkerIncompatibleVisuals
	);
}

/**
 * Single surface-routing decision shared by preview surface mounting and frame
 * scheduling so mount lifecycle and rAF dispatch cannot diverge.
 */
export function resolvePreviewSurfaceMode({
	isDegraded,
	isWorkerSurfaceSession,
	workerSurfaceAvailable,
	decodeBackend,
	hasWorkerIncompatibleVisuals,
}: {
	readonly isDegraded: boolean;
	readonly isWorkerSurfaceSession: boolean;
	readonly workerSurfaceAvailable: boolean;
	readonly decodeBackend: CodecBackendPreference | null;
	readonly hasWorkerIncompatibleVisuals: boolean;
}): PreviewSurfaceMode {
	if (isDegraded) return "degraded";
	if (
		workerSurfaceAvailable &&
		shouldUseWorkerPreviewForScene({
			isWorkerSurfaceSession,
			decodeBackend,
			hasWorkerIncompatibleVisuals,
		})
	) {
		return "worker";
	}
	return "main-gpu";
}
export function hasWorkerIncompatibleVisuals(
	tracks: readonly {
		readonly type: string;
		readonly elements: readonly {
			readonly type: string;
			readonly effects?: readonly { readonly type: string }[];
			readonly effectType?: string;
			readonly params?: Readonly<Record<string, unknown>>;
		}[];
	}[],
	options?: {
		/** Test seam: overrides the live stabilizer capability probe. */
		readonly stabilizerSupportsWorkerPreview?: () => boolean;
		/** Test seam: overrides the live panorama placement probe. */
		readonly panoramaSupportsWorkerPreview?: typeof panoramaModeSupportsWorkerPreview;
		readonly decodeBackend?: CodecBackendPreference | null;
	},
): boolean {
	const stabilizerProbe =
		options?.stabilizerSupportsWorkerPreview ?? stabilizerSupportsWorkerPreview;
	const panoramaProbe =
		options?.panoramaSupportsWorkerPreview ?? panoramaModeSupportsWorkerPreview;
	return tracks.some((track) =>
		track.elements.some(
			(element) =>
				// Sticker assets are rasterized on the main thread and consumed as
				// pre-rasterized PNG siblings in the Worker.
				// Panorama placement follows the provider that serves the element's
				// stitch mode: a provider that cannot run in the Worker keeps the
				// scene on the main thread. An absent param means the content
				// default (`direct`), which the Worker path renders natively.
				(typeof element.params?.["panorama.stitchMode"] === "string" &&
					!panoramaProbe(
						element.params["panorama.stitchMode"],
						element.params,
						options?.decodeBackend ?? null,
					)) ||
				// Gyro-enabled elements whose selected provider pair cannot be
				// instantiated equivalently in the Worker stay on the main thread.
				(element.type === "video" &&
					element.params?.["gyro.enabled"] === true &&
					stabilizerProbe() === false),
		),
	);
}

/**
 * Whether the provider serving `mode` can render on the Worker surface.
 * Conservative: a mode with no registered provider, or a provider without a
 * `renderPlacement` declaration, stays on the main thread.
 */
export function panoramaModeSupportsWorkerPreview(
	mode: string,
	params: Readonly<Record<string, unknown>> = {},
	decodeBackend: CodecBackendPreference | null = null,
): boolean {
	const providers = featureRegistry
		.getCapabilityLookup()
		.getAll("compute.panorama.stitch/v1") as readonly {
		readonly stitchModes?: readonly string[];
		readonly renderPlacement?: PanoramaRenderPlacement;
	}[];
	const provider = providers.find((candidate) =>
		candidate.stitchModes?.includes(mode),
	);
	const placement = provider?.renderPlacement;
	return (
		placement?.realms?.includes("worker") === true &&
		!placement.requiresMainPreview?.({
			mode,
			params,
			decodeBackend,
			platform: getCurrentPlatform(),
		})
	);
}

/**
 * Whether the active `feature.video.stabilization/v1` implementation can be
 * reproduced in the Worker preview. Unknown/absent services default to
 * `true` (public baseline); a service that returns `false` opts its elements
 * into main-thread-only rendering.
 */
export function stabilizerSupportsWorkerPreview(): boolean {
	const stabilizer = featureRegistry
		.getCapabilityLookup()
		.get("feature.video.stabilization/v1") as
		| { supportsWorkerPreview?: () => boolean }
		| undefined;
	return stabilizer?.supportsWorkerPreview?.() ?? true;
}
