import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";

export function aiProxyPlugin(): Plugin {
	return {
		name: "ai-proxy",
		configureServer(server) {
			server.middlewares.use("/api/ai/chat", async (req, res) => {
				if (req.method !== "POST") {
					res.statusCode = 405;
					res.end("Method not allowed");
					return;
				}

				const chunks: Buffer[] = [];
				for await (const chunk of req) chunks.push(chunk);
				let body: Record<string, unknown>;
				try {
					body = JSON.parse(Buffer.concat(chunks).toString());
				} catch {
					res.statusCode = 400;
					res.end("Invalid JSON");
					return;
				}

				const provider = (body.provider as string) ?? "openai";
				const baseUrl = (body.baseUrl as string) ?? "";
				const apiKey = (body.apiKey as string) ?? "";

				let isNativeAnthropic = false;
				try {
					isNativeAnthropic = new URL(baseUrl).hostname === "api.anthropic.com";
				} catch {
					/* not a valid URL, fall through to openai */
				}

				try {
					if (provider === "anthropic" && isNativeAnthropic) {
						await handleAnthropic(baseUrl, apiKey, body, res);
					} else {
						await handleOpenAI(baseUrl, apiKey, body, res);
					}
				} catch (err) {
					console.error(`[ai-proxy] ${provider} unhandled error:`, err);
					if (!res.headersSent) {
						res.statusCode = 502;
						res.end(err instanceof Error ? err.message : "Upstream error");
					}
				}
			});

			// --- GenAI passthrough proxy -------------------------------------
			// Volcengine Ark and OpenAI Images do NOT send permissive CORS
			// headers to browser origins, so every genai call must go through
			// this local proxy in Tauri dev / web dev. Single endpoint; route
			// selection lives in the JSON body's `route` field — mirrors the
			// Next.js counterpart at apps/web/src/app/api/genai/proxy/route.ts
			// so the client code hits the same path in both shells.
			server.middlewares.use("/api/genai/proxy", (req, res) => {
				console.log(`[ai-proxy] /api/genai/proxy ${req.method} ${req.url}`);
				return handleGenaiJsonPassthrough(req, res);
			});
		},
	};
}

// -----------------------------------------------------------------------
// GenAI passthrough — one endpoint, four upstream routes
// -----------------------------------------------------------------------

type GenaiRoute =
	| "seedance-create"
	| "seedance-get"
	| "seedance-cancel"
	| "seedance-fetch-video"
	| "minimax-fetch-video"
	| "minimax-create"
	| "minimax-get"
	| "minimax-cancel"
	| "openai-images";

interface GenaiEnvelope {
	route: GenaiRoute;
	baseUrl: string;
	apiKey: string;
	// seedance-create
	model?: string;
	content?: unknown[];
	ratio?: string;
	duration?: number;
	resolution?: string;
	seed?: number;
	watermark?: boolean;
	// minimax-create
	payload?: Record<string, unknown>;
	// seedance-get / seedance-cancel
	taskId?: string;
	// seedance-fetch-video (pre-signed TOS URL; no apiKey required)
	fetchUrl?: string;
	// openai-images
	prompt?: string;
	n?: number;
	size?: string;
}

async function handleGenaiJsonPassthrough(
	req: IncomingMessage,
	res: ServerResponse,
) {
	if (req.method !== "POST") {
		res.statusCode = 405;
		res.end("Method not allowed");
		return;
	}

	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk);
	let env: GenaiEnvelope;
	try {
		env = JSON.parse(Buffer.concat(chunks).toString());
	} catch {
		res.statusCode = 400;
		res.end("Invalid JSON");
		return;
	}

	if (env.route === "seedance-fetch-video") {
		if (!env.fetchUrl) {
			res.statusCode = 400;
			res.setHeader("Content-Type", "application/json");
			res.end(
				JSON.stringify({
					error: "seedance-fetch-video requires fetchUrl",
				}),
			);
			return;
		}
		await handleGenaiFetchVideo("seedance", env.fetchUrl, res);
		return;
	}
	if (env.route === "minimax-fetch-video") {
		if (!env.fetchUrl) {
			res.statusCode = 400;
			res.setHeader("Content-Type", "application/json");
			res.end(
				JSON.stringify({
					error: "minimax-fetch-video requires fetchUrl",
				}),
			);
			return;
		}
		await handleGenaiFetchVideo("minimax-h3", env.fetchUrl, res);
		return;
	}

	if (!env.route || !env.baseUrl || !env.apiKey) {
		const missing = [
			!env.route && "route",
			!env.baseUrl && "baseUrl",
			!env.apiKey && "apiKey",
		].filter(Boolean);
		res.statusCode = 400;
		res.setHeader("Content-Type", "application/json");
		res.end(
			JSON.stringify({
				error: `Missing: ${missing.join(", ")}`,
				hint: "Configure Ark key + baseUrl in the GenAI tab settings gear",
			}),
		);
		return;
	}

	const base = env.baseUrl.replace(/\/+$/, "");
	let upstreamUrl: string;
	let method: "POST" | "GET" | "DELETE";
	let upstreamBody: string | undefined;

	switch (env.route) {
		case "seedance-create": {
			upstreamUrl = `${base}/contents/generations/tasks`;
			method = "POST";
			const payload: Record<string, unknown> = {
				model: env.model,
				content: env.content,
			};
			if (env.ratio) payload.ratio = env.ratio;
			if (env.duration !== undefined) payload.duration = env.duration;
			if (env.resolution) payload.resolution = env.resolution;
			if (env.seed !== undefined) payload.seed = env.seed;
			if (env.watermark !== undefined) payload.watermark = env.watermark;
			upstreamBody = JSON.stringify(payload);
			break;
		}
		case "seedance-get": {
			if (!env.taskId) {
				res.statusCode = 400;
				res.end("Missing taskId");
				return;
			}
			upstreamUrl = `${base}/contents/generations/tasks/${encodeURIComponent(env.taskId)}`;
			method = "GET";
			break;
		}
		case "seedance-cancel": {
			if (!env.taskId) {
				res.statusCode = 400;
				res.end("Missing taskId");
				return;
			}
			upstreamUrl = `${base}/contents/generations/tasks/${encodeURIComponent(env.taskId)}`;
			method = "DELETE";
			break;
		}
		case "minimax-create": {
			if (!env.payload) {
				res.statusCode = 400;
				res.end("Missing payload");
				return;
			}
			upstreamUrl = `${base}/v2/video_generation`;
			method = "POST";
			upstreamBody = JSON.stringify(env.payload);
			break;
		}
		case "minimax-get": {
			if (!env.taskId) {
				res.statusCode = 400;
				res.end("Missing taskId");
				return;
			}
			upstreamUrl = `${base}/v2/query/video_generation/${encodeURIComponent(env.taskId)}`;
			method = "GET";
			break;
		}
		case "minimax-cancel": {
			if (!env.taskId) {
				res.statusCode = 400;
				res.end("Missing taskId");
				return;
			}
			upstreamUrl = `${base}/v2/video_generation/${encodeURIComponent(env.taskId)}`;
			method = "DELETE";
			break;
		}
		case "openai-images": {
			upstreamUrl = `${base}/images/generations`;
			method = "POST";
			upstreamBody = JSON.stringify({
				model: env.model,
				prompt: env.prompt,
				n: env.n,
				size: env.size,
			});
			break;
		}
		default:
			res.statusCode = 400;
			res.end("Unknown route");
			return;
	}

	console.log(`[ai-proxy] genai ${env.route} → ${method} ${upstreamUrl}`);

	try {
		const upstream = await fetch(upstreamUrl, {
			method,
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${env.apiKey}`,
			},
			body: upstreamBody,
		});
		const text = await upstream.text();
		if (upstream.status >= 400) {
			console.error(
				`[ai-proxy] genai ${env.route} upstream ${upstream.status}: ${text.slice(0, 500)}`,
			);
		}
		res.statusCode = upstream.status;
		res.setHeader(
			"Content-Type",
			upstream.headers.get("content-type") ?? "application/json",
		);
		res.end(text);
	} catch (err) {
		console.error(`[ai-proxy] genai ${env.route} error:`, err);
		if (!res.headersSent) {
			res.statusCode = 502;
			res.end(err instanceof Error ? err.message : "Upstream error");
		}
	}
}

async function handleOpenAI(
	baseUrl: string,
	apiKey: string,
	body: Record<string, unknown>,
	res: ServerResponse,
) {
	const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
	const upstreamBody: Record<string, unknown> = {
		model: body.model,
		messages: body.messages,
		stream: true,
	};
	if (body.tools && (body.tools as unknown[]).length > 0) {
		upstreamBody.tools = body.tools;
		upstreamBody.tool_choice = "auto";
	}

	console.log(`[ai-proxy] OpenAI → ${url} model=${body.model}`);

	const upstream = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify(upstreamBody),
	});

	if (!upstream.ok) {
		const text = await upstream.text().catch(() => "Unknown error");
		console.error(
			`[ai-proxy] OpenAI error ${upstream.status}: ${text.slice(0, 500)}`,
		);
		res.statusCode = upstream.status;
		res.end(text);
		return;
	}

	await streamResponse(upstream, res);
}

async function handleAnthropic(
	baseUrl: string,
	apiKey: string,
	body: Record<string, unknown>,
	res: ServerResponse,
) {
	const url = `${baseUrl.replace(/\/+$/, "")}/v1/messages`;

	const anthropicBody: Record<string, unknown> = {
		model: body.model,
		max_tokens: body.max_tokens ?? 8192,
		stream: body.stream ?? true,
		messages: body.messages,
	};
	if (body.system) anthropicBody.system = body.system;
	if (body.tools) {
		anthropicBody.tools = body.tools;
		if (body.tool_choice) anthropicBody.tool_choice = body.tool_choice;
	}

	console.log(`[ai-proxy] Anthropic → ${url} model=${body.model}`);

	const upstream = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-api-key": apiKey,
			"anthropic-version": "2023-06-01",
		},
		body: JSON.stringify(anthropicBody),
	});

	if (!upstream.ok) {
		const text = await upstream.text().catch(() => "Unknown error");
		console.error(
			`[ai-proxy] Anthropic error ${upstream.status}: ${text.slice(0, 500)}`,
		);
		res.statusCode = upstream.status;
		res.end(text);
		return;
	}

	await streamResponse(upstream, res);
}

async function streamResponse(upstream: Response, res: ServerResponse) {
	res.setHeader("Content-Type", "text/event-stream");
	res.setHeader("Cache-Control", "no-cache");
	res.setHeader("Connection", "keep-alive");

	const reader = upstream.body?.getReader();
	if (!reader) {
		res.statusCode = 502;
		res.end("No response body");
		return;
	}

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			res.write(value);
		}
	} catch (err) {
		console.error("[ai-proxy] stream read error:", err);
	}
	res.end();
}

// -----------------------------------------------------------------------
// Seedance video-fetch passthrough
//
// After Ark reports task success, it hands back a pre-signed URL on
// *.tos-cn-beijing.volces.com (Volcengine object storage). That host
// does NOT send Access-Control-Allow-Origin, so the browser cannot
// download the video directly. Route it through here.
//
// The URL is pre-signed (has X-Tos-Signature in the query), so we
// forward it without any Authorization header. To keep this proxy from
// becoming an open SSRF hop, only Volcengine hosts are allowed.
// -----------------------------------------------------------------------

const SEEDANCE_ALLOWED_HOSTS = [
	".tos-cn-beijing.volces.com",
	".volces.com",
	".volccdn.com",
];

const MINIMAX_ALLOWED_HOSTS = [
	"cdn.hailuoai.com",
	".minimax.io",
	"video-product.cdn.minimax.io",
	"filecdn.minimax.chat",
];

async function handleGenaiFetchVideo(
	provider: "seedance" | "minimax-h3",
	url: string,
	res: ServerResponse,
) {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		res.statusCode = 400;
		res.end("Invalid fetchUrl");
		return;
	}
	const host = parsed.hostname.toLowerCase();
	const allowlist =
		provider === "seedance" ? SEEDANCE_ALLOWED_HOSTS : MINIMAX_ALLOWED_HOSTS;
	const allowed = allowlist.some((entry) =>
		entry.startsWith(".")
			? host === entry.slice(1) || host.endsWith(entry)
			: host === entry,
	);
	if (!allowed) {
		console.warn(`[ai-proxy] ${provider}-fetch-video rejected host: ${host}`);
		res.statusCode = 403;
		res.end("Host not allowed");
		return;
	}
	if (parsed.protocol !== "https:") {
		res.statusCode = 400;
		res.end("Only https is allowed");
		return;
	}

	console.log(
		`[ai-proxy] ${provider}-fetch-video → ${parsed.origin}${parsed.pathname}`,
	);
	try {
		const upstream = await fetch(url, { method: "GET" });
		if (upstream.status >= 400) {
			const text = await upstream.text().catch(() => "");
			console.error(
				`[ai-proxy] ${provider}-fetch-video upstream ${upstream.status}: ${text.slice(0, 500)}`,
			);
			res.statusCode = upstream.status;
			res.end(text || upstream.statusText);
			return;
		}
		res.statusCode = upstream.status;
		const forward = [
			"content-type",
			"content-length",
			"accept-ranges",
			"last-modified",
			"etag",
		];
		for (const h of forward) {
			const v = upstream.headers.get(h);
			if (v) res.setHeader(h, v);
		}
		if (!upstream.body) {
			res.end();
			return;
		}
		const reader = upstream.body.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				res.write(value);
			}
		} catch (err) {
			console.error(`[ai-proxy] ${provider}-fetch-video stream error:`, err);
		}
		res.end();
	} catch (err) {
		console.error(`[ai-proxy] ${provider}-fetch-video error:`, err);
		if (!res.headersSent) {
			res.statusCode = 502;
			res.end(err instanceof Error ? err.message : "Upstream error");
		}
	}
}
