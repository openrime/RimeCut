/**
 * Seedance 2.0 client — talks to Volcengine Ark through the local proxy
 * at `/api/genai/proxy`. Ark does NOT send permissive CORS headers to
 * browser origins, so direct browser fetches fail preflight; the proxy
 * (Vite plugin in Tauri dev, Next.js route handler on the web) forwards
 * the request and returns the response body verbatim.
 *
 * Public API:
 * - `createSeedanceTask` — POST prompt+refs → task id
 * - `getSeedanceTask` — GET current status/result
 * - `pollSeedanceTask` — repeatedly `getSeedanceTask` until terminal
 * - `cancelSeedanceTask` — DELETE, best-effort
 */

const PROXY_PATH = "/api/genai/proxy";

export class SeedanceApiKeyMissingError extends Error {
	constructor() {
		super(
			"Volcengine Ark API key is not set. Configure it in the GenAI tab settings.",
		);
		this.name = "SeedanceApiKeyMissingError";
	}
}

export class SeedanceApiError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "SeedanceApiError";
	}
}

/**
 * Translate Ark's structured error payloads into single-line
 * user-facing messages. Ark returns
 *   { error: { code, message, type, param } }
 * — we surface the most useful bits and hide the giant request-id.
 * Falls back to the raw body for anything we don't recognize.
 */
export function friendlyArkError({
	status,
	body,
}: {
	status: number;
	body: string;
}): string {
	let code: string | undefined;
	let message: string | undefined;
	let param: string | undefined;
	try {
		const parsed = JSON.parse(body) as {
			error?: { code?: string; message?: string; param?: string };
		};
		code = parsed.error?.code;
		message = parsed.error?.message;
		param = parsed.error?.param;
	} catch {
		// not JSON — fall through
	}

	// Strip the request-id trailer so the toast isn't a wall of hex.
	const cleanMsg = (message ?? "").replace(/\s*Request id:.*$/i, "").trim();

	if (code === "InputImageSensitiveContentDetected.PrivacyInformation") {
		return (
			`Seedance rejected a reference image (${param ?? "unknown slot"}): it contains a real person's face. ` +
			`Seedance 2.0 does not accept photorealistic human faces — swap the image for an AI-generated / stylized portrait.`
		);
	}
	if (code === "InputImageSensitiveContentDetected") {
		return `Seedance rejected a reference image (${param ?? "unknown slot"}) as sensitive content. ${cleanMsg}`;
	}
	if (code === "InvalidParameter") {
		return `Seedance parameter error (${param ?? "content"}): ${cleanMsg}`;
	}
	if (code === "Unauthorized" || status === 401) {
		return `Ark authentication failed — check your API key in the GenAI tab settings.`;
	}
	if (code === "RateLimitExceeded" || status === 429) {
		return `Ark rate limit hit — wait a moment before retrying.`;
	}
	if (code && cleanMsg) return `Ark ${code}: ${cleanMsg}`;
	if (cleanMsg) return `Ark error (HTTP ${status}): ${cleanMsg}`;
	return `Ark request failed (HTTP ${status}): ${body || "no response body"}`;
}

export type SeedanceContentItem =
	| { type: "text"; text: string }
	| {
			type: "image_url";
			image_url: { url: string };
			/**
			 * Ark only accepts "first_frame" or "last_frame" on image
			 * content. Omit the field entirely for generic references
			 * (server 400s "invalid role specified for image content"
			 * otherwise).
			 */
			role?: "first_frame" | "last_frame";
	  }
	| {
			type: "video_url";
			video_url: { url: string };
			/** Only set for video-extend workflows; omit for references. */
			role?: "extend";
	  };

export interface CreateSeedanceTaskArgs {
	apiKey: string;
	baseUrl: string;
	model: string;
	content: SeedanceContentItem[];
	/**
	 * Ark accepts standard aspect strings; we accept the same. Some model
	 * variants expose extra parameters (ratio / duration / resolution) —
	 * we forward whatever the caller supplies without validation.
	 */
	ratio?: string;
	duration?: number;
	resolution?: "720p" | "1080p";
	seed?: number;
	watermark?: boolean;
	signal?: AbortSignal;
}

export interface SeedanceTaskResponse {
	id: string;
	status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
	content?: { video_url?: string };
	error?: { code?: string; message?: string };
}

async function callProxy<T>(
	envelope: Record<string, unknown>,
	apiKey: string,
	signal?: AbortSignal,
): Promise<T> {
	if (!apiKey.trim()) throw new SeedanceApiKeyMissingError();
	const response = await fetch(PROXY_PATH, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(envelope),
		signal,
	});
	if (!response.ok) {
		let detail = "";
		try {
			detail = await response.text();
		} catch {
			// best-effort
		}
		throw new SeedanceApiError(
			friendlyArkError({ status: response.status, body: detail }),
			response.status,
		);
	}
	// DELETE upstream may return empty body; guard.
	const text = await response.text();
	return (text ? JSON.parse(text) : {}) as T;
}

export async function createSeedanceTask({
	apiKey,
	baseUrl,
	model,
	content,
	ratio,
	duration,
	resolution,
	seed,
	watermark,
	signal,
}: CreateSeedanceTaskArgs): Promise<{ id: string }> {
	const envelope: Record<string, unknown> = {
		route: "seedance-create",
		baseUrl,
		apiKey,
		model,
		content,
	};
	if (ratio) envelope.ratio = ratio;
	if (duration !== undefined) envelope.duration = duration;
	if (resolution) envelope.resolution = resolution;
	if (seed !== undefined) envelope.seed = seed;
	if (watermark !== undefined) envelope.watermark = watermark;

	const data = await callProxy<{ id?: string }>(envelope, apiKey, signal);
	if (!data.id) throw new SeedanceApiError("Ark response missing task id.");
	return { id: data.id };
}

export async function getSeedanceTask({
	apiKey,
	baseUrl,
	taskId,
	signal,
}: {
	apiKey: string;
	baseUrl: string;
	taskId: string;
	signal?: AbortSignal;
}): Promise<SeedanceTaskResponse> {
	return callProxy<SeedanceTaskResponse>(
		{ route: "seedance-get", baseUrl, apiKey, taskId },
		apiKey,
		signal,
	);
}

export async function cancelSeedanceTask({
	apiKey,
	baseUrl,
	taskId,
	signal,
}: {
	apiKey: string;
	baseUrl: string;
	taskId: string;
	signal?: AbortSignal;
}): Promise<void> {
	await callProxy<Record<string, unknown>>(
		{ route: "seedance-cancel", baseUrl, apiKey, taskId },
		apiKey,
		signal,
	);
}

/**
 * Poll a Seedance task until it reaches a terminal state, with capped
 * backoff. Aborts cleanly when `signal` fires.
 */
export async function pollSeedanceTask({
	apiKey,
	baseUrl,
	taskId,
	signal,
	onProgress,
}: {
	apiKey: string;
	baseUrl: string;
	taskId: string;
	signal: AbortSignal;
	onProgress?: (t: SeedanceTaskResponse) => void;
}): Promise<SeedanceTaskResponse> {
	const backoff = [3_000, 3_000, 5_000, 5_000, 8_000, 12_000];
	let attempt = 0;
	while (!signal.aborted) {
		const task = await getSeedanceTask({ apiKey, baseUrl, taskId, signal });
		onProgress?.(task);
		if (
			task.status === "succeeded" ||
			task.status === "failed" ||
			task.status === "cancelled"
		)
			return task;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const timer = setTimeout(
			resolve,
			backoff[Math.min(attempt++, backoff.length - 1)],
		);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new DOMException("Aborted", "AbortError"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			await promise;
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}
	throw new DOMException("Aborted", "AbortError");
}
