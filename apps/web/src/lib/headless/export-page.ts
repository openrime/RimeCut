/**
 * Standalone CLI export page — the D4 "browser engine worker" for
 * `rimecut-cli export` (docs/rimecut-cli-for-agent.md §D4).
 *
 * Runs INSIDE the offscreen WebView the CLI spawns. Reuses the product
 * export chain (`runWorkerExport`) unchanged; the only additions are the
 * transport adapter (fetch the job spec from the CLI's localhost data
 * server instead of postMessage) and the media bridge (native-path media
 * ids resolve to `/media/<id>` served by the same server).
 *
 * The page context is a strict superset of the Web Worker context the
 * product chain normally runs in (AudioContext, HTMLCanvasElement, Image
 * all exist), so no product code is forked.
 */

// The bundle keeps `rimecut-wasm` external; the vendor directory carries
// the package verbatim and the index.html importmap points "rimecut-wasm"
// at the vendor files. wasm-bindgen glue loaded through the importmap
// fetches its .wasm sibling URL relative to the document — served from the
// same localhost origin, so it resolves.
import type {
	ExportJobRequest,
	ExportProgressUpdate,
	ExportResult,
	ProjectDocument,
} from "@rimecut/api/headless";
import type { MediaAsset } from "@/lib/media/types";
import type { TScene } from "@/lib/timeline/types";
import { runWorkerExport } from "@/lib/headless/worker-exporter";
import { WorkerMediaSource } from "@/lib/headless/worker-media-source";
// The product export chain reaches the WASM compositor, whose GPU runtime
// is page-global state initialized once per context (worker-compositor
// does this inside the worker; this page context is the equivalent owner).
import { initializeGpuRenderer } from "@/services/renderer/gpu-renderer";
import { collectSceneVideoInstances } from "@/services/renderer/scene-video-instances";
import { videoCache } from "@/services/video-cache/service";
import { OPFSAdapter } from "@/services/storage/opfs-adapter";

/** Query parameters the CLI appends to the page URL. */
interface PageConfig {
	/** Base URL of the CLI data server (same origin, e.g. http://127.0.0.1:PORT). */
	baseUrl: string;
	/** Token guarding all non-startup endpoints. */
	token: string;
	jobId: string;
}

function readConfig(): PageConfig {
	const params = new URLSearchParams(window.location.search);
	const baseUrl = params.get("baseUrl");
	const token = params.get("token");
	const jobId = params.get("jobId");
	if (!baseUrl || !token || !jobId) {
		throw new Error(
			"export page requires baseUrl, token and jobId query parameters",
		);
	}
	return { baseUrl, token, jobId };
}

async function fetchJson(url: string, init?: RequestInit): Promise<unknown> {
	const response = await fetch(url, init);
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new Error(`${url} -> ${response.status}: ${detail}`);
	}
	return response.json();
}

interface JobSpecResponse {
	document: ProjectDocument;
	request: ExportJobRequest;
	media: Array<{
		mediaId: string;
		name: string;
		mimeType: string;
		byteLength: number;
		width?: number;
		height?: number;
		duration?: number;
		fps?: number;
		hasAudio?: boolean;
	}>;
}

/**
 * Adapts server media descriptors into the product `MediaAsset` shape.
 *
 * `source.file` carries the real bytes — the display URL is only used by
 * DOM previews; mediabunny's `BlobSource` reads `source.file` lazily at
 * decode time.
 */
async function toMediaAssets(
	media: JobSpecResponse["media"],
	config: PageConfig,
): Promise<MediaAsset[]> {
	const entries = await Promise.all(
		media.map(async (entry) => {
			const response = await fetch(
				`${config.baseUrl}/media/${encodeURIComponent(entry.mediaId)}`,
				{ headers: { "x-rimecut-token": config.token } },
			);
			if (!response.ok) {
				throw new Error(
					`media fetch failed for ${entry.mediaId}: ${response.status}`,
				);
			}
			const bytes = await response.arrayBuffer();
			// Image elements resolve through the display URL (scene-builder
			// only builds ImageNodes for assets that carry one); mediabunny
			// video sources read source.file lazily instead. The blob URL
			// needs no auth header — the server URL would 401 inside <img>.
			const file = new File([bytes], entry.name, { type: entry.mimeType });
			const type = entry.mimeType.startsWith("image/") ? "image" : "video";
			const asset: MediaAsset = {
				id: entry.mediaId,
				name: entry.name,
				type,
				size: entry.byteLength,
				source: {
					kind: "file" as const,
					file,
				},
				url: URL.createObjectURL(file),
				lastModified: 0,
				width: entry.width,
				height: entry.height,
				duration: entry.duration,
				fps: entry.fps,
				hasAudio: entry.hasAudio,
			};
			return asset;
		}),
	);
	return entries;
}

async function reportFailure(
	config: PageConfig,
	message: string,
	stack?: string | null,
): Promise<void> {
	await fetch(`${config.baseUrl}/job/${config.jobId}/failure`, {
		method: "POST",
		headers: {
			"x-rimecut-token": config.token,
			"content-type": "application/json",
		},
		body: JSON.stringify({ message, stack: stack ?? null }),
	}).catch(() => {});
}

async function main(): Promise<void> {
	const config = readConfig();
	// The WASM compositor's GPU runtime must exist before the export chain
	// touches initCompositor/renderFrame; runWorkerExport itself never
	// initializes it (in the product the worker host does, pre-spawn).
	await initializeGpuRenderer();
	const headers = { "x-rimecut-token": config.token };
	const spec = (await fetchJson(`${config.baseUrl}/job/${config.jobId}`, {
		headers,
	})) as JobSpecResponse;

	const controller = new AbortController();
	const cancelPoll = window.setInterval(async () => {
		try {
			const state = (await fetchJson(
				`${config.baseUrl}/job/${config.jobId}/state`,
				{ headers },
			)) as { cancelled: boolean };
			if (state.cancelled) controller.abort();
		} catch {
			// Transient poll failure — the job completion path is
			// authoritative; a dead server also surfaces there.
		}
	}, 500);
	const mediaAssets = await toMediaAssets(spec.media, config);
	// Video nodes resolve frames through the page-global videoCache
	// singleton; without an attached source it returns null frames and
	// video elements render black (the worker host does this via
	// worker-adapter.ts:221; this page context is the equivalent owner).
	const mediaSource = new WorkerMediaSource();
	for (const asset of mediaAssets) mediaSource.set(asset);
	const exportScene = spec.document.scenes.find(
		(scene) => scene.sceneId === spec.request.sceneId,
	)?.payload as unknown as TScene | undefined;
	if (exportScene?.tracks?.main) {
		mediaSource.syncTimelineInstances(collectSceneVideoInstances(exportScene));
	}
	videoCache.attach(mediaSource);
	let result: ExportResult | null = null;
	let failure: Error | null = null;
	try {
		result = await runWorkerExport(
			spec.document,
			spec.request,
			mediaAssets,
			controller.signal,
			(update: ExportProgressUpdate) => {
				// Fire-and-forget progress; loss is acceptable, completion is
				// the authoritative signal.
				void fetch(`${config.baseUrl}/job/${config.jobId}/progress`, {
					method: "POST",
					headers: { ...headers, "content-type": "application/json" },
					body: JSON.stringify(update),
				}).catch(() => {});
			},
		);
	} catch (error) {
		failure = error instanceof Error ? error : new Error(String(error));
	} finally {
		window.clearInterval(cancelPoll);
		videoCache.clearAll();
	}

	if (failure) {
		await reportFailure(config, failure.message, failure.stack);
		return;
	}
	if (!result) {
		await reportFailure(config, "export ended without a result");
		return;
	}
	if (result.status === "failed") {
		await reportFailure(config, result.error?.message ?? "export failed");
		return;
	}
	if (result.status === "cancelled") {
		// runWorkerExport already returned a terminal state; the CLI
		// learns of cancellation through its own cancel flag.
		return;
	}

	// The product chain wrote the MP4 into the OPFS pool destination
	// (`kind: "pool"`). Read it back and POST the bytes to the CLI's
	// data plane (localhost loopback only — D4 forbids any other
	// destination crossing the WebView boundary).
	const separator = spec.request.destination.locator.lastIndexOf("/");
	if (separator < 1) {
		await reportFailure(config, "pool export locator must be directory/key");
		return;
	}
	const directory = spec.request.destination.locator.slice(0, separator);
	const key = spec.request.destination.locator.slice(separator + 1);
	const file = await new OPFSAdapter(directory).get(key);
	if (!file) {
		await reportFailure(
			config,
			`export reported success but pool file is missing: ${spec.request.destination.locator}`,
		);
		return;
	}
	const response = await fetch(`${config.baseUrl}/job/${config.jobId}/output`, {
		method: "POST",
		headers: { ...headers, "content-type": "application/octet-stream" },
		body: file,
	});
	if (!response.ok) {
		// A finished export whose bytes cannot reach the CLI is a
		// failure — report it so the job reaches a terminal state
		// instead of hanging until the CLI's timeout.
		const detail = await response.text().catch(() => "");
		await reportFailure(
			config,
			`output upload failed: ${response.status}${detail ? ` ${detail}` : ""}`,
		);
	}
}

main().catch((error) => {
	// Startup failures (missing params, dead server) still need to reach
	// the CLI; POST without a token would 401, so log to console — the CLI
	// surfaces WebView console errors on stderr.
	console.error(
		`export page failed: ${error instanceof Error ? error.stack : String(error)}`,
	);
});
