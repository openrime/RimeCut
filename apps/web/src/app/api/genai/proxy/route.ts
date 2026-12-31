import { NextResponse } from "next/server";
import {
	MINIMAX_ALLOWED_HOSTS,
	OPENAI_IMAGE_ALLOWED_HOSTS,
	SEEDANCE_ALLOWED_HOSTS,
	enforceProxyGuards,
	validateUpstreamUrl,
} from "../../_lib/upstream-url";

/**
 * Web-side proxy for the GenAI tab's Seedance 2.0 (Volcengine Ark) and
 * OpenAI image calls. Volcengine Ark and OpenAI Images do NOT send
 * `Access-Control-Allow-Origin` headers to browser origins, so every
 * call from the Next.js app must route through this endpoint.
 *
 * The Tauri counterpart is `apps/tauri/src/plugins/vite-plugin-ai-proxy.ts`
 * — same envelope shape so the client code can hit the same path in both
 * shells.
 *
 * Envelope (client-supplied, per-request):
 * ```
 * {
 *   route: 'seedance-create' | 'seedance-get' | 'seedance-cancel' | 'openai-images',
 *   baseUrl: string,
 *   apiKey: string,
 *   // route-specific fields...
 * }
 * ```
 */

interface GenaiEnvelope {
	route:
		| "seedance-create"
		| "seedance-get"
		| "seedance-cancel"
		| "seedance-fetch-video"
		| "minimax-fetch-video"
		| "minimax-create"
		| "minimax-get"
		| "minimax-cancel"
		| "openai-images";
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
	prompt?: string;
	n?: number;
	size?: string;
}

export async function POST(request: Request) {
	const guardResponse = await enforceProxyGuards(request);
	if (guardResponse) return guardResponse;

	let env: GenaiEnvelope;
	try {
		env = (await request.json()) as GenaiEnvelope;
	} catch {
		return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
	}

	if (env.route === "seedance-fetch-video") {
		if (!env.fetchUrl) {
			return NextResponse.json({ error: "Missing fetchUrl" }, { status: 400 });
		}
		return handleFetchVideo("seedance", env.fetchUrl);
	}
	if (env.route === "minimax-fetch-video") {
		if (!env.fetchUrl) {
			return NextResponse.json({ error: "Missing fetchUrl" }, { status: 400 });
		}
		return handleFetchVideo("minimax-h3", env.fetchUrl);
	}

	if (!env.route || !env.baseUrl || !env.apiKey) {
		return NextResponse.json(
			{ error: "Missing route, baseUrl, or apiKey" },
			{ status: 400 },
		);
	}

	const routeAllowlist = allowlistForRoute(env.route);
	if (!routeAllowlist) {
		return NextResponse.json({ error: "Unknown route" }, { status: 400 });
	}
	const validatedBase = await validateUpstreamUrl(env.baseUrl, {
		allowlist: routeAllowlist,
		isBaseUrl: true,
	});
	if (!validatedBase.ok) {
		return NextResponse.json(
			{ error: validatedBase.error },
			{ status: validatedBase.status },
		);
	}

	const base = validatedBase.url.toString().replace(/\/+$/, "");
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
			if (!env.taskId)
				return NextResponse.json({ error: "Missing taskId" }, { status: 400 });
			upstreamUrl = `${base}/contents/generations/tasks/${encodeURIComponent(env.taskId)}`;
			method = "GET";
			break;
		}
		case "seedance-cancel": {
			if (!env.taskId)
				return NextResponse.json({ error: "Missing taskId" }, { status: 400 });
			upstreamUrl = `${base}/contents/generations/tasks/${encodeURIComponent(env.taskId)}`;
			method = "DELETE";
			break;
		}
		case "minimax-create": {
			if (!env.payload)
				return NextResponse.json({ error: "Missing payload" }, { status: 400 });
			upstreamUrl = `${base}/v2/video_generation`;
			method = "POST";
			upstreamBody = JSON.stringify(env.payload);
			break;
		}
		case "minimax-get": {
			if (!env.taskId)
				return NextResponse.json({ error: "Missing taskId" }, { status: 400 });
			upstreamUrl = `${base}/v2/query/video_generation/${encodeURIComponent(env.taskId)}`;
			method = "GET";
			break;
		}
		case "minimax-cancel": {
			if (!env.taskId)
				return NextResponse.json({ error: "Missing taskId" }, { status: 400 });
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
			return NextResponse.json({ error: "Unknown route" }, { status: 400 });
	}

	try {
		const upstream = await fetch(upstreamUrl, {
			method,
			redirect: "error",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${env.apiKey}`,
			},
			body: upstreamBody,
		});
		const text = await upstream.text();
		return new Response(text, {
			status: upstream.status,
			headers: {
				"Content-Type":
					upstream.headers.get("content-type") ?? "application/json",
			},
		});
	} catch (err) {
		return NextResponse.json(
			{
				error: err instanceof Error ? err.message : "Failed to reach upstream",
			},
			{ status: 502 },
		);
	}
}

function allowlistForRoute(
	route: GenaiEnvelope["route"],
): readonly string[] | null {
	switch (route) {
		case "seedance-create":
		case "seedance-get":
		case "seedance-cancel":
			return SEEDANCE_ALLOWED_HOSTS;
		case "minimax-create":
		case "minimax-get":
		case "minimax-cancel":
			return MINIMAX_ALLOWED_HOSTS;
		case "openai-images":
			return OPENAI_IMAGE_ALLOWED_HOSTS;
		default:
			return null;
	}
}

// -----------------------------------------------------------------------
// Seedance video-fetch passthrough
//
// Ark returns a pre-signed URL on *.tos-cn-beijing.volces.com which does
// not send CORS headers. Route the download through here.
// URL is pre-signed → forward without Authorization. Restrict to
// Volcengine / MiniMax hosts and block private IPs + redirects so this
// endpoint isn't a general-purpose SSRF hop.
// -----------------------------------------------------------------------

async function handleFetchVideo(
	provider: "seedance" | "minimax-h3",
	url: string,
) {
	const allowlist =
		provider === "seedance" ? SEEDANCE_ALLOWED_HOSTS : MINIMAX_ALLOWED_HOSTS;
	const validated = await validateUpstreamUrl(url, {
		allowlist,
		isBaseUrl: false,
	});
	if (!validated.ok) {
		return NextResponse.json(
			{ error: validated.error },
			{ status: validated.status },
		);
	}
	try {
		const upstream = await fetch(validated.url.toString(), {
			method: "GET",
			redirect: "error",
		});
		const headers = new Headers();
		for (const h of [
			"content-type",
			"content-length",
			"accept-ranges",
			"last-modified",
			"etag",
		]) {
			const v = upstream.headers.get(h);
			if (v) headers.set(h, v);
		}
		return new Response(upstream.body, {
			status: upstream.status,
			headers,
		});
	} catch (err) {
		return NextResponse.json(
			{
				error: err instanceof Error ? err.message : "Failed to reach upstream",
			},
			{ status: 502 },
		);
	}
}
