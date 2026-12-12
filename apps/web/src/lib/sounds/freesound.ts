import { z } from "zod";
import type { SoundEffect } from "@/lib/sounds/types";

/**
 * Freesound API client — called direct-from-browser using a
 * user-supplied API token (BYOK, see `stores/freesound-settings-store.ts`).
 *
 * Freesound's apiv2 sets `Access-Control-Allow-Origin: *` on every
 * response, so no server proxy is required. Under Tauri this is the only
 * way the search can work at all (no Next.js runtime).
 *
 * Get a free key: https://freesound.org/apiv2/apply/
 */

const FREESOUND_BASE_URL = "https://freesound.org/apiv2/search/text/";
const FREESOUND_FIELDS =
	"id,name,description,url,previews,download,duration,filesize,type,channels,bitrate,bitdepth,samplerate,username,tags,license,created,num_downloads,avg_rating,num_ratings";

export type FreesoundSort = "downloads" | "rating" | "created" | "score";

export type FreesoundFiltersMode = "effects" | "none";

export interface FreesoundSearchArgs {
	apiKey: string;
	query?: string;
	page?: number;
	pageSize?: number;
	sort?: FreesoundSort;
	minRating?: number;
	commercialOnly?: boolean;
	/**
	 * `"effects"` (default): applies the curated SFX filter chain used by the
	 * Sounds panel (duration ≤ 30s, min rating, license family, tag whitelist).
	 * `"none"`: raw Freesound search — appropriate for LLM natural-language
	 * queries where recall matters and the model handles ranking.
	 */
	filtersMode?: FreesoundFiltersMode;
	signal?: AbortSignal;
}

export interface FreesoundSearchResponse {
	count: number;
	next: string | null;
	previous: string | null;
	results: SoundEffect[];
}

const freesoundResultSchema = z.object({
	id: z.number(),
	name: z.string(),
	description: z.string(),
	url: z.string().url(),
	previews: z
		.object({
			"preview-hq-mp3": z.string().url(),
			"preview-lq-mp3": z.string().url(),
			"preview-hq-ogg": z.string().url(),
			"preview-lq-ogg": z.string().url(),
		})
		.optional(),
	download: z.string().url().optional(),
	duration: z.number(),
	filesize: z.number(),
	type: z.string(),
	channels: z.number(),
	bitrate: z.number(),
	bitdepth: z.number(),
	samplerate: z.number(),
	username: z.string(),
	tags: z.array(z.string()),
	license: z.string(),
	created: z.string(),
	num_downloads: z.number().optional(),
	avg_rating: z.number().optional(),
	num_ratings: z.number().optional(),
});

const freesoundResponseSchema = z.object({
	count: z.number(),
	next: z.string().url().nullable(),
	previous: z.string().url().nullable(),
	results: z.array(freesoundResultSchema),
});

/** Freesound's `?sort=` uses `score` alone but every other sort key needs a `_desc` suffix. */
function buildSortParameter({
	query,
	sort,
}: {
	query: string | undefined;
	sort: FreesoundSort;
}): string {
	if (!query) return `${sort}_desc`;
	return sort === "score" ? "score" : `${sort}_desc`;
}

function applyEffectsFilters({
	params,
	minRating,
	commercialOnly,
}: {
	params: URLSearchParams;
	minRating: number;
	commercialOnly: boolean;
}): void {
	params.append("filter", "duration:[* TO 30.0]");
	params.append("filter", `avg_rating:[${minRating} TO *]`);

	if (commercialOnly) {
		params.append(
			"filter",
			'license:("Attribution" OR "Creative Commons 0" OR "Attribution Noncommercial" OR "Attribution Commercial")',
		);
	}

	params.append(
		"filter",
		"tag:sound-effect OR tag:sfx OR tag:foley OR tag:ambient OR tag:nature OR tag:mechanical OR tag:electronic OR tag:impact OR tag:whoosh OR tag:explosion",
	);
}

function transformFreesoundResult(
	result: z.infer<typeof freesoundResultSchema>,
): SoundEffect {
	return {
		id: result.id,
		name: result.name,
		description: result.description,
		url: result.url,
		previewUrl:
			result.previews?.["preview-hq-mp3"] ||
			result.previews?.["preview-lq-mp3"],
		downloadUrl: result.download,
		duration: result.duration,
		filesize: result.filesize,
		type: result.type,
		channels: result.channels,
		bitrate: result.bitrate,
		bitdepth: result.bitdepth,
		samplerate: result.samplerate,
		username: result.username,
		tags: result.tags,
		license: result.license,
		created: result.created,
		downloads: result.num_downloads || 0,
		rating: result.avg_rating || 0,
		ratingCount: result.num_ratings || 0,
	};
}

export class FreesoundApiKeyMissingError extends Error {
	constructor() {
		super("A Freesound API key is required. Add one in the Sounds panel.");
		this.name = "FreesoundApiKeyMissingError";
	}
}

export class FreesoundApiError extends Error {
	readonly status: number;
	constructor({ status, message }: { status: number; message: string }) {
		super(message);
		this.status = status;
		this.name = "FreesoundApiError";
	}
}

function throwForBadResponse(response: Response): never {
	if (response.status === 401) {
		throw new FreesoundApiError({
			status: 401,
			message: "Invalid Freesound API key. Check the key in Sounds settings.",
		});
	}
	if (response.status === 404) {
		throw new FreesoundApiError({
			status: 404,
			message: "Sound not found on Freesound.",
		});
	}
	if (response.status === 429) {
		throw new FreesoundApiError({
			status: 429,
			message: "Freesound rate limit hit. Wait a moment and retry.",
		});
	}
	throw new FreesoundApiError({
		status: response.status,
		message: `Freesound request failed (HTTP ${response.status}).`,
	});
}

export async function searchFreesoundEffects({
	apiKey,
	query,
	page = 1,
	pageSize = 20,
	sort = "downloads",
	minRating = 3,
	commercialOnly = true,
	filtersMode = "effects",
	signal,
}: FreesoundSearchArgs): Promise<FreesoundSearchResponse> {
	if (!apiKey.trim()) {
		throw new FreesoundApiKeyMissingError();
	}

	const params = new URLSearchParams({
		query: query ?? "",
		token: apiKey,
		page: page.toString(),
		page_size: pageSize.toString(),
		sort: buildSortParameter({ query, sort }),
		fields: FREESOUND_FIELDS,
	});
	if (filtersMode === "effects") {
		applyEffectsFilters({ params, minRating, commercialOnly });
	}

	const response = await fetch(`${FREESOUND_BASE_URL}?${params.toString()}`, {
		signal,
	});

	if (!response.ok) throwForBadResponse(response);

	const raw = await response.json();
	const parsed = freesoundResponseSchema.safeParse(raw);
	if (!parsed.success) {
		throw new FreesoundApiError({
			status: 502,
			message: "Unexpected response shape from Freesound.",
		});
	}

	return {
		count: parsed.data.count,
		next: parsed.data.next,
		previous: parsed.data.previous,
		results: parsed.data.results.map(transformFreesoundResult),
	};
}

const FREESOUND_INSTANCE_BASE = "https://freesound.org/apiv2/sounds";

export interface FreesoundLookupArgs {
	apiKey: string;
	soundId: number;
	signal?: AbortSignal;
}

/**
 * Fetch a single sound by Freesound ID. Used by the agent's add tool when
 * the target isn't in the local cache (e.g. across sessions or after a
 * fresh search history).
 */
export async function getFreesoundSound({
	apiKey,
	soundId,
	signal,
}: FreesoundLookupArgs): Promise<SoundEffect> {
	if (!apiKey.trim()) throw new FreesoundApiKeyMissingError();

	const params = new URLSearchParams({
		token: apiKey,
		fields: FREESOUND_FIELDS,
	});
	const response = await fetch(
		`${FREESOUND_INSTANCE_BASE}/${encodeURIComponent(soundId)}/?${params}`,
		{ signal },
	);
	if (!response.ok) throwForBadResponse(response);

	const parsed = freesoundResultSchema.safeParse(await response.json());
	if (!parsed.success) {
		throw new FreesoundApiError({
			status: 502,
			message: "Unexpected response shape from Freesound.",
		});
	}
	return transformFreesoundResult(parsed.data);
}
