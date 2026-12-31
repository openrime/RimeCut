import { NextResponse } from "next/server";
import { z } from "zod";
import {
	AI_CHAT_ALLOWED_HOSTS,
	enforceProxyGuards,
	validateUpstreamUrl,
} from "../../_lib/upstream-url";

const requestSchema = z.object({
	baseUrl: z.string().url(),
	apiKey: z.string().min(1),
	model: z.string().min(1),
	messages: z.array(
		z.object({
			role: z.enum(["system", "user", "assistant", "tool"]),
			content: z.string().nullable(),
			tool_calls: z.array(z.any()).optional(),
			tool_call_id: z.string().optional(),
		}),
	),
	tools: z.array(z.any()).optional(),
});

export async function POST(request: Request) {
	const guardResponse = await enforceProxyGuards(request);
	if (guardResponse) return guardResponse;

	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const parsed = requestSchema.safeParse(body);
	if (!parsed.success) {
		return NextResponse.json(
			{ error: "Invalid request", details: parsed.error.issues },
			{ status: 400 },
		);
	}

	const { baseUrl, apiKey, model, messages, tools } = parsed.data;
	const validated = await validateUpstreamUrl(baseUrl, {
		allowlist: AI_CHAT_ALLOWED_HOSTS,
		isBaseUrl: true,
	});
	if (!validated.ok) {
		return NextResponse.json(
			{ error: validated.error },
			{ status: validated.status },
		);
	}

	const normalizedBase = validated.url.toString().replace(/\/+$/, "");
	const url = `${normalizedBase}/chat/completions`;

	try {
		const upstreamBody: Record<string, unknown> = {
			model,
			messages,
			stream: true,
		};
		if (tools && tools.length > 0) {
			upstreamBody.tools = tools;
			upstreamBody.tool_choice = "auto";
		}
		const upstream = await fetch(url, {
			method: "POST",
			redirect: "error",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${apiKey}`,
			},
			body: JSON.stringify(upstreamBody),
		});

		if (!upstream.ok) {
			const text = await upstream.text().catch(() => "Unknown error");
			return NextResponse.json(
				{ error: `Upstream error: ${text}` },
				{ status: upstream.status },
			);
		}

		if (!upstream.body) {
			return NextResponse.json(
				{ error: "No response body from upstream" },
				{ status: 502 },
			);
		}

		return new Response(upstream.body, {
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
			},
		});
	} catch (error) {
		return NextResponse.json(
			{
				error:
					error instanceof Error ? error.message : "Failed to reach upstream",
			},
			{ status: 502 },
		);
	}
}
