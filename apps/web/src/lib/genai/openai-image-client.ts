/**
 * OpenAI `gpt-image-1` client — talks to the OpenAI Images API through
 * the local proxy at `/api/genai/proxy`. Same rules as Seedance: OpenAI
 * does not permit browser-origin direct calls with the `Authorization`
 * header, so the request routes through the Tauri Vite plugin / Next.js
 * API route.
 *
 * Returns raw base64 → the caller wraps it as a `File` and hands it to
 * `MediaManager.addMediaAsset`.
 */

const PROXY_PATH = "/api/genai/proxy";

export class OpenAIImageApiKeyMissingError extends Error {
	constructor() {
		super("OpenAI API key is not set. Configure it in the GenAI tab settings.");
		this.name = "OpenAIImageApiKeyMissingError";
	}
}

export class OpenAIImageApiError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "OpenAIImageApiError";
	}
}

export type OpenAIImageSize = "1024x1024" | "1024x1536" | "1536x1024" | "auto";

export interface GenerateOpenAIImageArgs {
	apiKey: string;
	baseUrl: string;
	model: string;
	prompt: string;
	n?: number;
	size?: OpenAIImageSize;
	signal?: AbortSignal;
}

export interface OpenAIImageResult {
	/** Raw PNG bytes as base64 (no `data:` prefix). */
	b64: string;
	mimeType: "image/png";
}

/**
 * Map aspect ratio → OpenAI's discrete size enum. `gpt-image-1` only
 * supports a small set of sizes; we pick the closest match and let Ark /
 * Seedance handle the actual aspect at video-generation time.
 */
export function pickOpenAIImageSize(aspectRatio: string): OpenAIImageSize {
	switch (aspectRatio) {
		case "1:1":
			return "1024x1024";
		case "9:16":
			return "1024x1536";
		case "16:9":
		case "2.35:1":
			return "1536x1024";
		default:
			return "1024x1024";
	}
}

export async function generateOpenAIImages({
	apiKey,
	baseUrl,
	model,
	prompt,
	n = 1,
	size = "1024x1024",
	signal,
}: GenerateOpenAIImageArgs): Promise<OpenAIImageResult[]> {
	if (!apiKey.trim()) throw new OpenAIImageApiKeyMissingError();

	const response = await fetch(PROXY_PATH, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			route: "openai-images",
			baseUrl,
			apiKey,
			model,
			prompt,
			n,
			size,
		}),
		signal,
	});

	if (!response.ok) {
		let detail = "";
		try {
			detail = await response.text();
		} catch {
			// best-effort
		}
		throw new OpenAIImageApiError(
			`OpenAI Images request failed (HTTP ${response.status}): ${detail || response.statusText}`,
			response.status,
		);
	}

	const data = (await response.json()) as {
		data?: Array<{ b64_json?: string; url?: string }>;
	};
	if (!data.data?.length)
		throw new OpenAIImageApiError("OpenAI Images response missing data.");

	// gpt-image-1 always returns b64_json; url is unsupported.
	return data.data
		.filter((d): d is { b64_json: string } => Boolean(d.b64_json))
		.map((d) => ({ b64: d.b64_json, mimeType: "image/png" as const }));
}
