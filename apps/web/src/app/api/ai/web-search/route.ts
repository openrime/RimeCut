import { NextResponse } from "next/server";
import { z } from "zod";
import {
	WEB_SEARCH_PROVIDERS,
	executeWebSearch,
} from "@/lib/ai/web-search-client";

const webSearchEnvelopeSchema = z.object({
	request: z
		.object({
			query: z.string().max(1000).optional(),
			latitude: z.number().min(-90).max(90).optional(),
			longitude: z.number().min(-180).max(180).optional(),
			radiusMeters: z.number().min(50).max(50_000).optional(),
			language: z.string().max(32).optional(),
			maxResults: z.number().int().min(1).max(10).optional(),
			includeDomains: z.array(z.string().max(128)).max(8).optional(),
		})
		.strict(),
	config: z
		.object({
			enabled: z.boolean(),
			provider: z.enum(WEB_SEARCH_PROVIDERS),
			baseUrl: z.string().max(512),
			apiKey: z.string().max(512),
		})
		.strict(),
});

export async function POST(request: Request) {
	let rawBody: unknown;
	try {
		rawBody = await request.json();
	} catch {
		return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const parsed = webSearchEnvelopeSchema.safeParse(rawBody);
	if (!parsed.success) {
		return NextResponse.json(
			{ error: "Invalid web search request", details: parsed.error.issues },
			{ status: 400 },
		);
	}

	const { request: searchRequest, config } = parsed.data;
	const disallowPrivateSearxng =
		process.env.NODE_ENV === "production" &&
		process.env.RIMECUT_ALLOW_PRIVATE_SEARXNG !== "1";

	try {
		const result = await executeWebSearch(searchRequest, config, {
			fetchFn: fetch,
			signal: request.signal,
			requireHttpsForHosted: true,
			disallowPrivateNetwork:
				config.provider !== "searxng" || disallowPrivateSearxng,
		});
		return NextResponse.json(result);
	} catch (error) {
		const message =
			error instanceof Error ? error.message : "Web search upstream failure";
		const isClientError =
			/disabled|Invalid|must |Supply |API key|requires an https|restricted host|private network|Unsupported/i.test(
				message,
			);
		return NextResponse.json(
			{ error: message },
			{ status: isClientError ? 400 : 502 },
		);
	}
}
