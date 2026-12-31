export const WEB_SEARCH_PROVIDERS = [
	"auto",
	"tavily",
	"bocha",
	"brave",
	"serper",
	"exa",
	"searxng",
] as const;

export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number];

export interface WebSearchConfig {
	enabled: boolean;
	provider: WebSearchProvider;
	baseUrl: string;
	apiKey: string;
}

export interface WebSearchRequest {
	query?: string;
	latitude?: number;
	longitude?: number;
	radiusMeters?: number;
	language?: string;
	maxResults?: number;
	includeDomains?: string[];
}

export interface WebSearchLocationInfo {
	latitude: number;
	longitude: number;
	displayName: string;
	name?: string;
	category?: string;
	type?: string;
	address?: Record<string, string>;
	elevationMeters?: number;
	wikipedia?: string;
	wikidata?: string;
}

export interface WebSearchResultItem {
	title: string;
	url: string;
	snippet: string;
	source?: string;
	publishedDate?: string;
	score?: number;
	distanceMeters?: number;
	latitude?: number;
	longitude?: number;
}

export interface WebSearchResponse {
	provider: WebSearchProvider;
	query: string;
	answer?: string;
	location?: WebSearchLocationInfo;
	results: WebSearchResultItem[];
}

export const WEB_SEARCH_PROVIDER_DEFAULTS: Record<
	WebSearchProvider,
	{ defaultUrl: string; requiresApiKey: boolean }
> = {
	auto: { defaultUrl: "", requiresApiKey: false },
	tavily: { defaultUrl: "https://api.tavily.com", requiresApiKey: true },
	bocha: { defaultUrl: "https://api.bochaai.com/v1", requiresApiKey: true },
	brave: {
		defaultUrl: "https://api.search.brave.com/res/v1",
		requiresApiKey: true,
	},
	serper: { defaultUrl: "https://google.serper.dev", requiresApiKey: true },
	exa: { defaultUrl: "https://api.exa.ai", requiresApiKey: true },
	searxng: { defaultUrl: "http://localhost:8080", requiresApiKey: false },
};

const DEFAULT_MAX_RESULTS = 5;
const MIN_MAX_RESULTS = 1;
const MAX_MAX_RESULTS = 10;
const DEFAULT_RADIUS_METERS = 2_000;
const MIN_RADIUS_METERS = 50;
const MAX_RADIUS_METERS = 50_000;
const MAX_SNIPPET_CHARS = 480;
const MAX_ANSWER_CHARS = 900;
const DEFAULT_TIMEOUT_MS = 15_000;
const PUBLIC_USER_AGENT = "RimeCut/1.0 (+https://github.com/openrime/rimecut)";

const SUPPORTED_WIKI_LANGS = new Set([
	"en",
	"zh",
	"ja",
	"es",
	"de",
	"fr",
	"it",
	"nl",
	"pt",
	"ru",
	"ko",
]);

export function isWebSearchProvider(
	value: unknown,
): value is WebSearchProvider {
	return (
		typeof value === "string" &&
		(WEB_SEARCH_PROVIDERS as readonly string[]).includes(value)
	);
}

function clipText(value: string, maxChars: number): string {
	const cleaned = value.replace(/\s+/g, " ").trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function stripHtml(value: string): string {
	return value
		.replace(/<[^>]*>/g, " ")
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&nbsp;/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function clampInt(
	value: number | undefined,
	min: number,
	max: number,
	fallback: number,
): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, Math.round(value)));
}

function parseIpv4Octets(host: string): number[] | null {
	const parts = host.split(".");
	if (parts.length !== 4) return null;
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const num = Number(part);
		if (num < 0 || num > 255) return null;
		octets.push(num);
	}
	return octets;
}

export function isMetadataOrUnspecifiedHost(hostname: string): boolean {
	const normalized = hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	if (
		!normalized ||
		normalized === "0.0.0.0" ||
		normalized === "::" ||
		normalized === "0:0:0:0:0:0:0:0" ||
		normalized === "metadata.google.internal" ||
		normalized === "metadata" ||
		normalized.endsWith(".internal")
	) {
		return true;
	}
	const v4MappedMatch = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
	const ipv4 = parseIpv4Octets(v4MappedMatch ? v4MappedMatch[1] : normalized);
	if (ipv4) {
		const [a, b] = ipv4;
		// 0.0.0.0/8 or 169.254.0.0/16 (link-local / cloud metadata)
		if (a === 0 || (a === 169 && b === 254)) return true;
	}
	if (/^fe[89ab][0-9a-f]:/.test(normalized)) {
		return true;
	}
	return false;
}

export function isPrivateOrLoopbackHost(hostname: string): boolean {
	if (isMetadataOrUnspecifiedHost(hostname)) return true;
	const normalized = hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	if (
		normalized === "localhost" ||
		normalized.endsWith(".localhost") ||
		normalized.endsWith(".local") ||
		normalized === "::1" ||
		normalized === "0:0:0:0:0:0:0:1"
	) {
		return true;
	}
	const v4MappedMatch = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
	const ipv4 = parseIpv4Octets(v4MappedMatch ? v4MappedMatch[1] : normalized);
	if (ipv4) {
		const [a, b] = ipv4;
		if (a === 127 || a === 10) return true;
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a === 100 && b >= 64 && b <= 127) return true;
	}
	if (/^f[cd][0-9a-f]{2}:/.test(normalized)) {
		return true;
	}
	return false;
}

export function resolveProviderBaseUrl(
	provider: WebSearchProvider,
	configuredBaseUrl: string,
	options?: {
		requireHttps?: boolean;
		disallowPrivateNetwork?: boolean;
	},
): string {
	if (provider === "auto") return "";
	const raw =
		configuredBaseUrl.trim() ||
		WEB_SEARCH_PROVIDER_DEFAULTS[provider].defaultUrl;
	if (!raw) {
		throw new Error(
			`Base URL is required for web search provider "${provider}".`,
		);
	}
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error(`Invalid web search base URL: "${raw}".`);
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		throw new Error("Web search base URL must use http:// or https://.");
	}
	if (parsed.username || parsed.password) {
		throw new Error("Web search base URL must not embed credentials.");
	}
	if (options?.requireHttps && parsed.protocol !== "https:") {
		throw new Error(
			`Web search provider "${provider}" requires an https:// base URL.`,
		);
	}
	if (isMetadataOrUnspecifiedHost(parsed.hostname)) {
		throw new Error("Web search base URL points to a restricted host.");
	}
	if (
		options?.disallowPrivateNetwork &&
		isPrivateOrLoopbackHost(parsed.hostname)
	) {
		throw new Error(
			"Web search base URL cannot target a loopback or private network address on the Web proxy.",
		);
	}
	return raw.replace(/\/+$/, "");
}

function normalizeDomains(domains?: readonly string[]): string[] {
	if (!domains?.length) return [];
	const normalized: string[] = [];
	for (const entry of domains) {
		const clean = entry
			.trim()
			.toLowerCase()
			.replace(/^https?:\/\//, "")
			.replace(/\/.*$/, "")
			.replace(/^\.+|\.+$/g, "");
		if (
			clean &&
			/^[a-z0-9.-]+\.[a-z]{2,}$/.test(clean) &&
			!normalized.includes(clean)
		) {
			normalized.push(clean);
		}
	}
	return normalized.slice(0, 8);
}

function matchesDomains(url: string, domains: readonly string[]): boolean {
	if (domains.length === 0) return true;
	try {
		const host = new URL(url).hostname.toLowerCase();
		return domains.some((d) => host === d || host.endsWith(`.${d}`));
	} catch {
		return false;
	}
}

function applySiteFilterToQuery(
	query: string,
	domains: readonly string[],
): string {
	if (domains.length === 0 || /\bsite:/i.test(query)) return query;
	if (domains.length === 1) return `${query} site:${domains[0]}`;
	const clause = domains
		.slice(0, 3)
		.map((d) => `site:${d}`)
		.join(" OR ");
	return `${query} (${clause})`;
}

function resolveLanguagePreferences(
	language?: string,
	query?: string,
): { wikiLang: string; acceptLanguage: string; hl: string } {
	const trimmed = language?.trim();
	if (trimmed) {
		const primary = trimmed.split(/[-_]/)[0]?.toLowerCase() ?? "en";
		const wikiLang = SUPPORTED_WIKI_LANGS.has(primary) ? primary : "en";
		return {
			wikiLang,
			acceptLanguage: `${trimmed},en;q=0.7`,
			hl: trimmed,
		};
	}
	const text = query ?? "";
	if (/[\u3040-\u30ff]/.test(text)) {
		return {
			wikiLang: "ja",
			acceptLanguage: "ja,en;q=0.7",
			hl: "ja",
		};
	}
	if (/[\u4e00-\u9fff]/.test(text)) {
		return {
			wikiLang: "zh",
			acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.7",
			hl: "zh-CN",
		};
	}
	return {
		wikiLang: "en",
		acceptLanguage: "en,zh-CN;q=0.7",
		hl: "en",
	};
}

function createTimeoutSignal(
	callerSignal?: AbortSignal,
	timeoutMs = DEFAULT_TIMEOUT_MS,
): { signal: AbortSignal; cleanup: () => void } {
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new Error("Web search request timed out.")),
		timeoutMs,
	);
	const onAbort = () =>
		controller.abort(callerSignal?.reason ?? new Error("Aborted"));
	if (callerSignal) {
		if (callerSignal.aborted) {
			clearTimeout(timer);
			controller.abort(callerSignal.reason ?? new Error("Aborted"));
		} else {
			callerSignal.addEventListener("abort", onAbort, { once: true });
		}
	}
	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timer);
			callerSignal?.removeEventListener("abort", onAbort);
		},
	};
}

function sanitizeResultItem(raw: {
	title?: unknown;
	url?: unknown;
	snippet?: unknown;
	source?: unknown;
	publishedDate?: unknown;
	score?: unknown;
	distanceMeters?: unknown;
	latitude?: unknown;
	longitude?: unknown;
}): WebSearchResultItem | null {
	const url = typeof raw.url === "string" ? raw.url.trim() : "";
	if (!url || (!url.startsWith("https://") && !url.startsWith("http://"))) {
		return null;
	}
	const titleRaw = typeof raw.title === "string" ? stripHtml(raw.title) : "";
	const title = clipText(titleRaw || url, 160);
	const snippetRaw =
		typeof raw.snippet === "string" ? stripHtml(raw.snippet) : "";
	const snippet = clipText(snippetRaw, MAX_SNIPPET_CHARS);
	const source =
		typeof raw.source === "string" && raw.source.trim()
			? clipText(raw.source, 64)
			: undefined;
	const publishedDate =
		typeof raw.publishedDate === "string" && raw.publishedDate.trim()
			? clipText(raw.publishedDate, 48)
			: undefined;
	const score =
		typeof raw.score === "number" && Number.isFinite(raw.score)
			? Number(raw.score.toFixed(4))
			: undefined;
	const distanceMeters =
		typeof raw.distanceMeters === "number" &&
		Number.isFinite(raw.distanceMeters) &&
		raw.distanceMeters >= 0
			? Math.round(raw.distanceMeters)
			: undefined;
	const latitude =
		typeof raw.latitude === "number" &&
		Number.isFinite(raw.latitude) &&
		raw.latitude >= -90 &&
		raw.latitude <= 90
			? Number(raw.latitude.toFixed(6))
			: undefined;
	const longitude =
		typeof raw.longitude === "number" &&
		Number.isFinite(raw.longitude) &&
		raw.longitude >= -180 &&
		raw.longitude <= 180
			? Number(raw.longitude.toFixed(6))
			: undefined;

	return {
		title,
		url,
		snippet,
		...(source !== undefined ? { source } : {}),
		...(publishedDate !== undefined ? { publishedDate } : {}),
		...(score !== undefined ? { score } : {}),
		...(distanceMeters !== undefined ? { distanceMeters } : {}),
		...(latitude !== undefined ? { latitude } : {}),
		...(longitude !== undefined ? { longitude } : {}),
	};
}

function deduplicateResults(
	items: readonly WebSearchResultItem[],
	domains: readonly string[],
	maxResults: number,
): WebSearchResultItem[] {
	const seenUrls = new Set<string>();
	const output: WebSearchResultItem[] = [];
	for (const item of items) {
		if (!matchesDomains(item.url, domains)) continue;
		const key = item.url.replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();
		if (seenUrls.has(key)) continue;
		seenUrls.add(key);
		output.push(item);
		if (output.length >= maxResults) break;
	}
	return output;
}

function haversineMeters(
	lat1: number,
	lon1: number,
	lat2: number,
	lon2: number,
): number {
	const toRad = Math.PI / 180;
	const dLat = (lat2 - lat1) * toRad;
	const dLon = (lon2 - lon1) * toRad;
	const a =
		Math.sin(dLat / 2) ** 2 +
		Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
	return 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function fetchNominatimReverse(
	latitude: number,
	longitude: number,
	acceptLanguage: string,
	fetchFn: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<WebSearchLocationInfo | undefined> {
	const params = new URLSearchParams({
		format: "jsonv2",
		lat: latitude.toFixed(6),
		lon: longitude.toFixed(6),
		zoom: "18",
		addressdetails: "1",
		extratags: "1",
	});
	const res = await fetchFn(
		`https://nominatim.openstreetmap.org/reverse?${params.toString()}`,
		{
			method: "GET",
			headers: {
				Accept: "application/json",
				"Accept-Language": acceptLanguage,
				"User-Agent": PUBLIC_USER_AGENT,
			},
			signal,
		},
	);
	if (!res.ok) {
		throw new Error(`Nominatim reverse geocode HTTP ${res.status}`);
	}
	const data = (await res.json()) as Record<string, unknown>;
	if (typeof data.error === "string") return undefined;
	const displayName =
		typeof data.display_name === "string" ? data.display_name.trim() : "";
	if (!displayName) return undefined;

	const rawAddress =
		data.address &&
		typeof data.address === "object" &&
		!Array.isArray(data.address)
			? (data.address as Record<string, unknown>)
			: undefined;
	const address: Record<string, string> = {};
	if (rawAddress) {
		for (const [k, v] of Object.entries(rawAddress)) {
			if (typeof v === "string" && v.trim()) {
				address[k] = clipText(v, 120);
			}
		}
	}

	const extratags =
		data.extratags &&
		typeof data.extratags === "object" &&
		!Array.isArray(data.extratags)
			? (data.extratags as Record<string, unknown>)
			: undefined;
	const eleRaw =
		typeof extratags?.ele === "string"
			? Number.parseFloat(extratags.ele)
			: undefined;
	const elevationMeters =
		eleRaw !== undefined && Number.isFinite(eleRaw) ? eleRaw : undefined;
	const wikipedia =
		typeof extratags?.wikipedia === "string" && extratags.wikipedia.trim()
			? clipText(extratags.wikipedia, 120)
			: undefined;
	const wikidata =
		typeof extratags?.wikidata === "string" && extratags.wikidata.trim()
			? clipText(extratags.wikidata, 48)
			: undefined;
	const name =
		typeof data.name === "string" && data.name.trim()
			? clipText(data.name, 120)
			: undefined;
	const category =
		typeof data.category === "string" && data.category.trim()
			? clipText(data.category, 48)
			: undefined;
	const type =
		typeof data.type === "string" && data.type.trim()
			? clipText(data.type, 48)
			: undefined;

	return {
		latitude: Number(latitude.toFixed(6)),
		longitude: Number(longitude.toFixed(6)),
		displayName: clipText(displayName, 300),
		...(name !== undefined ? { name } : {}),
		...(category !== undefined ? { category } : {}),
		...(type !== undefined ? { type } : {}),
		...(Object.keys(address).length > 0 ? { address } : {}),
		...(elevationMeters !== undefined ? { elevationMeters } : {}),
		...(wikipedia !== undefined ? { wikipedia } : {}),
		...(wikidata !== undefined ? { wikidata } : {}),
	};
}

async function fetchNominatimSearch(
	query: string,
	acceptLanguage: string,
	maxResults: number,
	fetchFn: typeof globalThis.fetch,
	signal: AbortSignal,
	originCoords?: { latitude: number; longitude: number },
): Promise<WebSearchResultItem[]> {
	const params = new URLSearchParams({
		format: "jsonv2",
		q: query,
		addressdetails: "1",
		extratags: "1",
		limit: String(Math.min(5, maxResults)),
	});
	const res = await fetchFn(
		`https://nominatim.openstreetmap.org/search?${params.toString()}`,
		{
			method: "GET",
			headers: {
				Accept: "application/json",
				"Accept-Language": acceptLanguage,
				"User-Agent": PUBLIC_USER_AGENT,
			},
			signal,
		},
	);
	if (!res.ok) {
		throw new Error(`Nominatim search HTTP ${res.status}`);
	}
	const list = (await res.json()) as unknown;
	if (!Array.isArray(list)) return [];

	const items: WebSearchResultItem[] = [];
	for (const raw of list) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		const displayName =
			typeof entry.display_name === "string" ? entry.display_name.trim() : "";
		const lat =
			typeof entry.lat === "string" ? Number.parseFloat(entry.lat) : Number.NaN;
		const lon =
			typeof entry.lon === "string" ? Number.parseFloat(entry.lon) : Number.NaN;
		if (!displayName || !Number.isFinite(lat) || !Number.isFinite(lon)) {
			continue;
		}
		const osmType = typeof entry.osm_type === "string" ? entry.osm_type : "";
		const osmId =
			typeof entry.osm_id === "number" || typeof entry.osm_id === "string"
				? String(entry.osm_id)
				: "";
		const url =
			osmType && osmId
				? `https://www.openstreetmap.org/${osmType}/${osmId}`
				: `https://www.openstreetmap.org/?mlat=${lat.toFixed(6)}&mlon=${lon.toFixed(6)}#map=16/${lat.toFixed(6)}/${lon.toFixed(6)}`;
		const name =
			typeof entry.name === "string" && entry.name.trim()
				? entry.name.trim()
				: displayName.split(",")[0]?.trim() || displayName;
		const category = [entry.category, entry.type]
			.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
			.join("/");
		const snippetParts = [
			displayName,
			category ? `Type: ${category}` : "",
			`Coordinates: ${lat.toFixed(6)}, ${lon.toFixed(6)}`,
		].filter(Boolean);
		const distanceMeters = originCoords
			? haversineMeters(originCoords.latitude, originCoords.longitude, lat, lon)
			: undefined;

		const item = sanitizeResultItem({
			title: name,
			url,
			snippet: snippetParts.join(" · "),
			source: "OpenStreetMap",
			distanceMeters,
			latitude: lat,
			longitude: lon,
		});
		if (item) items.push(item);
	}
	return items;
}

async function fetchWikipediaGeoSearchOnce(
	wikiLang: string,
	latitude: number,
	longitude: number,
	radiusMeters: number,
	maxResults: number,
	fetchFn: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
	// MediaWiki geosearch supports gsradius up to 10,000 m.
	const boundedRadius = Math.min(
		10_000,
		Math.max(50, Math.round(radiusMeters)),
	);
	const params = new URLSearchParams({
		action: "query",
		generator: "geosearch",
		ggscoord: `${latitude.toFixed(6)}|${longitude.toFixed(6)}`,
		ggsradius: String(boundedRadius),
		ggslimit: String(Math.min(10, maxResults)),
		prop: "coordinates|extracts|info",
		exintro: "1",
		explaintext: "1",
		exchars: "360",
		inprop: "url",
		format: "json",
		origin: "*",
	});
	const res = await fetchFn(
		`https://${wikiLang}.wikipedia.org/w/api.php?${params.toString()}`,
		{
			method: "GET",
			headers: {
				Accept: "application/json",
				"User-Agent": PUBLIC_USER_AGENT,
			},
			signal,
		},
	);
	if (!res.ok) {
		throw new Error(`Wikipedia geosearch HTTP ${res.status}`);
	}
	const payload = (await res.json()) as {
		query?: { pages?: Record<string, Record<string, unknown>> };
	};
	const pages = payload.query?.pages;
	if (!pages) return [];

	const items: Array<{ dist: number; item: WebSearchResultItem }> = [];
	for (const page of Object.values(pages)) {
		const title = typeof page.title === "string" ? page.title : "";
		const fullurl =
			typeof page.fullurl === "string"
				? page.fullurl
				: title
					? `https://${wikiLang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`
					: "";
		const extract = typeof page.extract === "string" ? page.extract : "";
		const coordsArr = Array.isArray(page.coordinates)
			? (page.coordinates as Array<Record<string, unknown>>)
			: [];
		const coord = coordsArr[0];
		const lat = typeof coord?.lat === "number" ? coord.lat : undefined;
		const lon = typeof coord?.lon === "number" ? coord.lon : undefined;
		const dist =
			lat !== undefined &&
			lon !== undefined &&
			Number.isFinite(lat) &&
			Number.isFinite(lon)
				? haversineMeters(latitude, longitude, lat, lon)
				: Number.POSITIVE_INFINITY;

		const sanitized = sanitizeResultItem({
			title,
			url: fullurl,
			snippet:
				extract ||
				`Wikipedia landmark near ${latitude.toFixed(4)}, ${longitude.toFixed(4)}`,
			source: `Wikipedia (${wikiLang})`,
			distanceMeters: Number.isFinite(dist) ? dist : undefined,
			latitude: lat,
			longitude: lon,
		});
		if (sanitized) {
			items.push({ dist, item: sanitized });
		}
	}
	items.sort((a, b) => a.dist - b.dist);
	return items.map((entry) => entry.item);
}

async function fetchWikipediaGeoSearch(
	wikiLang: string,
	latitude: number,
	longitude: number,
	radiusMeters: number,
	maxResults: number,
	fetchFn: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
	const primary = await fetchWikipediaGeoSearchOnce(
		wikiLang,
		latitude,
		longitude,
		radiusMeters,
		maxResults,
		fetchFn,
		signal,
	);
	if (primary.length > 0 || wikiLang === "en") return primary;
	return fetchWikipediaGeoSearchOnce(
		"en",
		latitude,
		longitude,
		radiusMeters,
		maxResults,
		fetchFn,
		signal,
	);
}

async function fetchWikipediaTextSearchOnce(
	wikiLang: string,
	query: string,
	maxResults: number,
	fetchFn: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
	const params = new URLSearchParams({
		action: "query",
		generator: "search",
		gsrsearch: query,
		gsrlimit: String(Math.min(10, maxResults)),
		prop: "extracts|info|coordinates",
		exintro: "1",
		explaintext: "1",
		exchars: "420",
		inprop: "url",
		format: "json",
		origin: "*",
	});
	const res = await fetchFn(
		`https://${wikiLang}.wikipedia.org/w/api.php?${params.toString()}`,
		{
			method: "GET",
			headers: {
				Accept: "application/json",
				"User-Agent": PUBLIC_USER_AGENT,
			},
			signal,
		},
	);
	if (!res.ok) {
		throw new Error(`Wikipedia search HTTP ${res.status}`);
	}
	const payload = (await res.json()) as {
		query?: { pages?: Record<string, Record<string, unknown>> };
	};
	const pages = payload.query?.pages;
	if (!pages) return [];

	const ordered = Object.values(pages).sort((a, b) => {
		const idxA = typeof a.index === "number" ? a.index : 999;
		const idxB = typeof b.index === "number" ? b.index : 999;
		return idxA - idxB;
	});

	const items: WebSearchResultItem[] = [];
	for (const page of ordered) {
		const title = typeof page.title === "string" ? page.title : "";
		const fullurl =
			typeof page.fullurl === "string"
				? page.fullurl
				: title
					? `https://${wikiLang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`
					: "";
		const extract = typeof page.extract === "string" ? page.extract : "";
		const coordsArr = Array.isArray(page.coordinates)
			? (page.coordinates as Array<Record<string, unknown>>)
			: [];
		const coord = coordsArr[0];
		const item = sanitizeResultItem({
			title,
			url: fullurl,
			snippet: extract,
			source: `Wikipedia (${wikiLang})`,
			latitude: typeof coord?.lat === "number" ? coord.lat : undefined,
			longitude: typeof coord?.lon === "number" ? coord.lon : undefined,
		});
		if (item) items.push(item);
	}
	return items;
}

async function fetchDuckDuckGoInstantAnswer(
	query: string,
	maxResults: number,
	fetchFn: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<{ answer?: string; results: WebSearchResultItem[] }> {
	const params = new URLSearchParams({
		q: query,
		format: "json",
		no_html: "1",
		skip_disambig: "1",
	});
	const res = await fetchFn(
		`https://api.duckduckgo.com/?${params.toString()}`,
		{
			method: "GET",
			headers: {
				Accept: "application/json",
				"User-Agent": PUBLIC_USER_AGENT,
			},
			signal,
		},
	);
	if (!res.ok) {
		throw new Error(`DuckDuckGo Instant Answer HTTP ${res.status}`);
	}
	const data = (await res.json()) as Record<string, unknown>;
	const results: WebSearchResultItem[] = [];
	const abstractText =
		typeof data.AbstractText === "string" ? data.AbstractText.trim() : "";
	const abstractUrl =
		typeof data.AbstractURL === "string" ? data.AbstractURL.trim() : "";
	const heading = typeof data.Heading === "string" ? data.Heading.trim() : "";
	const answerText =
		typeof data.Answer === "string" ? stripHtml(data.Answer) : "";

	if (abstractText && abstractUrl) {
		const primary = sanitizeResultItem({
			title: heading || query,
			url: abstractUrl,
			snippet: abstractText,
			source:
				typeof data.AbstractSource === "string" && data.AbstractSource.trim()
					? data.AbstractSource
					: "DuckDuckGo",
		});
		if (primary) results.push(primary);
	}

	const collectTopics = (topics: unknown) => {
		if (!Array.isArray(topics)) return;
		for (const topic of topics) {
			if (results.length >= maxResults) return;
			if (!topic || typeof topic !== "object") continue;
			const record = topic as Record<string, unknown>;
			if (Array.isArray(record.Topics)) {
				collectTopics(record.Topics);
				continue;
			}
			const firstUrl =
				typeof record.FirstURL === "string" ? record.FirstURL : "";
			const text = typeof record.Text === "string" ? record.Text : "";
			if (!firstUrl || !text) continue;
			const item = sanitizeResultItem({
				title: text.split(" - ")[0] || text,
				url: firstUrl,
				snippet: text,
				source: "DuckDuckGo",
			});
			if (item) results.push(item);
		}
	};
	collectTopics(data.Results);
	collectTopics(data.RelatedTopics);

	const answer = answerText || abstractText || undefined;
	return {
		...(answer ? { answer: clipText(answer, MAX_ANSWER_CHARS) } : {}),
		results,
	};
}

async function searchTavily(
	baseUrl: string,
	apiKey: string,
	query: string,
	maxResults: number,
	includeDomains: readonly string[],
	fetchFn: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<{ answer?: string; results: WebSearchResultItem[] }> {
	const res = await fetchFn(`${baseUrl}/search`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify({
			query,
			max_results: maxResults,
			include_answer: true,
			search_depth: "basic",
			...(includeDomains.length > 0 ? { include_domains: includeDomains } : {}),
		}),
		signal,
	});
	if (!res.ok) {
		const errText = await res.text().catch(() => "");
		throw new Error(
			`Tavily search failed (HTTP ${res.status})${errText ? `: ${clipText(errText, 180)}` : ""}`,
		);
	}
	const data = (await res.json()) as Record<string, unknown>;
	const answer =
		typeof data.answer === "string" && data.answer.trim()
			? clipText(data.answer, MAX_ANSWER_CHARS)
			: undefined;
	const rawResults = Array.isArray(data.results) ? data.results : [];
	const results: WebSearchResultItem[] = [];
	for (const raw of rawResults) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		const item = sanitizeResultItem({
			title: entry.title,
			url: entry.url,
			snippet: entry.content ?? entry.snippet,
			source: "Tavily",
			publishedDate: entry.published_date,
			score: entry.score,
		});
		if (item) {
			results.push(item);
			if (results.length >= maxResults) break;
		}
	}
	return { ...(answer ? { answer } : {}), results };
}

async function searchBocha(
	baseUrl: string,
	apiKey: string,
	query: string,
	maxResults: number,
	domains: readonly string[],
	fetchFn: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<{ answer?: string; results: WebSearchResultItem[] }> {
	const res = await fetchFn(`${baseUrl}/web-search`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify({
			query: applySiteFilterToQuery(query, domains),
			count: maxResults,
			summary: true,
		}),
		signal,
	});
	if (!res.ok) {
		const errText = await res.text().catch(() => "");
		throw new Error(
			`Bocha search failed (HTTP ${res.status})${errText ? `: ${clipText(errText, 180)}` : ""}`,
		);
	}
	const payload = (await res.json()) as Record<string, unknown>;
	const container =
		payload.data && typeof payload.data === "object"
			? (payload.data as Record<string, unknown>)
			: payload;
	const webPages =
		container.webPages && typeof container.webPages === "object"
			? (container.webPages as Record<string, unknown>)
			: undefined;
	const rawList = Array.isArray(webPages?.value)
		? webPages.value
		: Array.isArray(container.results)
			? container.results
			: [];
	const results: WebSearchResultItem[] = [];
	for (const raw of rawList) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		const item = sanitizeResultItem({
			title: entry.name ?? entry.title,
			url: entry.url,
			snippet: entry.summary ?? entry.snippet,
			source:
				typeof entry.siteName === "string" && entry.siteName.trim()
					? entry.siteName
					: "Bocha",
			publishedDate: entry.datePublished ?? entry.dateLastCrawled,
		});
		if (item) results.push(item);
	}
	return { results };
}

async function searchBrave(
	baseUrl: string,
	apiKey: string,
	query: string,
	maxResults: number,
	domains: readonly string[],
	acceptLanguage: string,
	fetchFn: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<{ answer?: string; results: WebSearchResultItem[] }> {
	const params = new URLSearchParams({
		q: applySiteFilterToQuery(query, domains),
		count: String(maxResults),
	});
	const res = await fetchFn(`${baseUrl}/web/search?${params.toString()}`, {
		method: "GET",
		headers: {
			Accept: "application/json",
			"Accept-Language": acceptLanguage,
			"X-Subscription-Token": apiKey,
		},
		signal,
	});
	if (!res.ok) {
		const errText = await res.text().catch(() => "");
		throw new Error(
			`Brave search failed (HTTP ${res.status})${errText ? `: ${clipText(errText, 180)}` : ""}`,
		);
	}
	const payload = (await res.json()) as {
		web?: { results?: unknown[] };
	};
	const rawList = Array.isArray(payload.web?.results)
		? payload.web.results
		: [];
	const results: WebSearchResultItem[] = [];
	for (const raw of rawList) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		const item = sanitizeResultItem({
			title: entry.title,
			url: entry.url,
			snippet: entry.description ?? entry.snippet,
			source: "Brave",
			publishedDate: entry.age ?? entry.page_age,
		});
		if (item) results.push(item);
	}
	return { results };
}

async function searchSerper(
	baseUrl: string,
	apiKey: string,
	query: string,
	maxResults: number,
	domains: readonly string[],
	hl: string,
	fetchFn: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<{ answer?: string; results: WebSearchResultItem[] }> {
	const res = await fetchFn(`${baseUrl}/search`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-API-KEY": apiKey,
		},
		body: JSON.stringify({
			q: applySiteFilterToQuery(query, domains),
			num: maxResults,
			hl,
		}),
		signal,
	});
	if (!res.ok) {
		const errText = await res.text().catch(() => "");
		throw new Error(
			`Serper search failed (HTTP ${res.status})${errText ? `: ${clipText(errText, 180)}` : ""}`,
		);
	}
	const payload = (await res.json()) as Record<string, unknown>;
	const answerBox =
		payload.answerBox && typeof payload.answerBox === "object"
			? (payload.answerBox as Record<string, unknown>)
			: undefined;
	const kg =
		payload.knowledgeGraph && typeof payload.knowledgeGraph === "object"
			? (payload.knowledgeGraph as Record<string, unknown>)
			: undefined;
	const answerRaw =
		(typeof answerBox?.answer === "string" && answerBox.answer) ||
		(typeof answerBox?.snippet === "string" && answerBox.snippet) ||
		(typeof kg?.description === "string" && kg.description) ||
		"";
	const answer = answerRaw.trim()
		? clipText(answerRaw, MAX_ANSWER_CHARS)
		: undefined;
	const rawList = Array.isArray(payload.organic) ? payload.organic : [];
	const results: WebSearchResultItem[] = [];
	for (const raw of rawList) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		const item = sanitizeResultItem({
			title: entry.title,
			url: entry.link ?? entry.url,
			snippet: entry.snippet,
			source: "Serper",
			publishedDate: entry.date,
		});
		if (item) {
			results.push(item);
			if (results.length >= maxResults) break;
		}
	}
	return { ...(answer ? { answer } : {}), results };
}

async function searchExa(
	baseUrl: string,
	apiKey: string,
	query: string,
	maxResults: number,
	includeDomains: readonly string[],
	fetchFn: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<{ answer?: string; results: WebSearchResultItem[] }> {
	const res = await fetchFn(`${baseUrl}/search`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-api-key": apiKey,
		},
		body: JSON.stringify({
			query,
			numResults: maxResults,
			contents: { text: { maxCharacters: MAX_SNIPPET_CHARS } },
			...(includeDomains.length > 0 ? { includeDomains } : {}),
		}),
		signal,
	});
	if (!res.ok) {
		const errText = await res.text().catch(() => "");
		throw new Error(
			`Exa search failed (HTTP ${res.status})${errText ? `: ${clipText(errText, 180)}` : ""}`,
		);
	}
	const payload = (await res.json()) as { results?: unknown[] };
	const rawList = Array.isArray(payload.results) ? payload.results : [];
	const results: WebSearchResultItem[] = [];
	for (const raw of rawList) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		const highlights = Array.isArray(entry.highlights)
			? entry.highlights
					.filter((h): h is string => typeof h === "string")
					.join(" ")
			: "";
		const item = sanitizeResultItem({
			title: entry.title,
			url: entry.url,
			snippet:
				typeof entry.text === "string" && entry.text.trim()
					? entry.text
					: highlights,
			source: "Exa",
			publishedDate: entry.publishedDate,
			score: entry.score,
		});
		if (item) results.push(item);
	}
	return { results };
}

async function searchSearxng(
	baseUrl: string,
	apiKey: string,
	query: string,
	maxResults: number,
	domains: readonly string[],
	hl: string,
	fetchFn: typeof globalThis.fetch,
	signal: AbortSignal,
): Promise<{ answer?: string; results: WebSearchResultItem[] }> {
	const params = new URLSearchParams({
		q: applySiteFilterToQuery(query, domains),
		format: "json",
		language: hl,
	});
	const headers: Record<string, string> = {
		Accept: "application/json",
	};
	if (apiKey.trim()) {
		headers.Authorization = `Bearer ${apiKey.trim()}`;
	}
	const res = await fetchFn(`${baseUrl}/search?${params.toString()}`, {
		method: "GET",
		headers,
		signal,
	});
	if (!res.ok) {
		const errText = await res.text().catch(() => "");
		throw new Error(
			`SearXNG search failed (HTTP ${res.status})${errText ? `: ${clipText(errText, 180)}` : ""}`,
		);
	}
	const payload = (await res.json()) as {
		answers?: unknown[];
		results?: unknown[];
	};
	const firstAnswer = Array.isArray(payload.answers)
		? payload.answers.find(
				(a): a is string => typeof a === "string" && a.trim().length > 0,
			)
		: undefined;
	const answer = firstAnswer
		? clipText(firstAnswer, MAX_ANSWER_CHARS)
		: undefined;
	const rawList = Array.isArray(payload.results) ? payload.results : [];
	const results: WebSearchResultItem[] = [];
	for (const raw of rawList) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		const item = sanitizeResultItem({
			title: entry.title,
			url: entry.url,
			snippet: entry.content ?? entry.snippet,
			source:
				typeof entry.engine === "string" && entry.engine.trim()
					? `SearXNG (${entry.engine})`
					: "SearXNG",
			publishedDate: entry.publishedDate,
			score: entry.score,
		});
		if (item) {
			results.push(item);
			if (results.length >= maxResults) break;
		}
	}
	return { ...(answer ? { answer } : {}), results };
}

export interface ExecuteWebSearchOptions {
	fetchFn?: typeof globalThis.fetch;
	signal?: AbortSignal;
	timeoutMs?: number;
	requireHttpsForHosted?: boolean;
	disallowPrivateNetwork?: boolean;
}

export async function executeWebSearch(
	request: WebSearchRequest,
	config: WebSearchConfig,
	options: ExecuteWebSearchOptions = {},
): Promise<WebSearchResponse> {
	if (!config.enabled) {
		throw new Error(
			"Web search is disabled. Enable Web Search in the Agent Settings panel.",
		);
	}
	if (!isWebSearchProvider(config.provider)) {
		throw new Error(
			`Unsupported web search provider: "${String(config.provider)}".`,
		);
	}

	const hasLat = request.latitude !== undefined;
	const hasLon = request.longitude !== undefined;
	if (hasLat !== hasLon) {
		throw new Error("Supply both latitude and longitude together.");
	}
	if (hasLat && hasLon) {
		if (
			typeof request.latitude !== "number" ||
			!Number.isFinite(request.latitude) ||
			request.latitude < -90 ||
			request.latitude > 90
		) {
			throw new Error("latitude must be between -90 and 90 degrees.");
		}
		if (
			typeof request.longitude !== "number" ||
			!Number.isFinite(request.longitude) ||
			request.longitude < -180 ||
			request.longitude > 180
		) {
			throw new Error("longitude must be between -180 and 180 degrees.");
		}
	}

	const rawQuery = request.query?.trim() ?? "";
	if (!rawQuery && !hasLat) {
		throw new Error(
			"Supply a non-empty search query, or supply latitude and longitude coordinates.",
		);
	}

	const providerMeta = WEB_SEARCH_PROVIDER_DEFAULTS[config.provider];
	const apiKey = config.apiKey.trim();
	if (providerMeta.requiresApiKey && !apiKey) {
		throw new Error(
			`API key is not configured for web search provider "${config.provider}". Switch Web Search to Auto (Free) or enter an API key in Agent Settings.`,
		);
	}

	const baseUrl = resolveProviderBaseUrl(config.provider, config.baseUrl, {
		requireHttps:
			options.requireHttpsForHosted && config.provider !== "searxng",
		disallowPrivateNetwork: options.disallowPrivateNetwork,
	});

	const maxResults = clampInt(
		request.maxResults,
		MIN_MAX_RESULTS,
		MAX_MAX_RESULTS,
		DEFAULT_MAX_RESULTS,
	);
	const radiusMeters = clampInt(
		request.radiusMeters,
		MIN_RADIUS_METERS,
		MAX_RADIUS_METERS,
		DEFAULT_RADIUS_METERS,
	);
	const domains = normalizeDomains(request.includeDomains);
	const { wikiLang, acceptLanguage, hl } = resolveLanguagePreferences(
		request.language,
		rawQuery,
	);
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const { signal, cleanup } = createTimeoutSignal(
		options.signal,
		options.timeoutMs,
	);

	try {
		const errors: string[] = [];
		let location: WebSearchLocationInfo | undefined;
		const collectedResults: WebSearchResultItem[] = [];
		let providerAnswer: string | undefined;

		if (hasLat && hasLon) {
			const lat = request.latitude as number;
			const lon = request.longitude as number;
			const [revSettled, geoWikiSettled] = await Promise.allSettled([
				fetchNominatimReverse(lat, lon, acceptLanguage, fetchFn, signal),
				fetchWikipediaGeoSearch(
					wikiLang,
					lat,
					lon,
					radiusMeters,
					maxResults,
					fetchFn,
					signal,
				),
			]);
			if (revSettled.status === "fulfilled") {
				location = revSettled.value;
			} else {
				errors.push(
					revSettled.reason instanceof Error
						? revSettled.reason.message
						: String(revSettled.reason),
				);
			}
			if (geoWikiSettled.status === "fulfilled") {
				collectedResults.push(...geoWikiSettled.value);
			} else {
				errors.push(
					geoWikiSettled.reason instanceof Error
						? geoWikiSettled.reason.message
						: String(geoWikiSettled.reason),
				);
			}
		}

		// Determine effective text query when calling a text search backend.
		const locationContextLabel =
			location?.name ||
			location?.address?.tourism ||
			location?.address?.city ||
			location?.address?.town ||
			location?.address?.county ||
			location?.address?.state ||
			location?.displayName.split(",")[0]?.trim() ||
			"";

		const shouldRunTextSearch =
			rawQuery.length > 0 ||
			(config.provider !== "auto" && (hasLat || rawQuery.length > 0));

		const effectiveTextQuery = rawQuery
			? hasLat &&
				locationContextLabel &&
				!rawQuery.toLowerCase().includes(locationContextLabel.toLowerCase())
				? `${locationContextLabel} ${rawQuery}`
				: rawQuery
			: hasLat
				? locationContextLabel ||
					`${(request.latitude as number).toFixed(5)}, ${(request.longitude as number).toFixed(5)}`
				: "";

		if (shouldRunTextSearch && effectiveTextQuery) {
			if (config.provider === "auto") {
				const originCoords =
					hasLat && hasLon
						? {
								latitude: request.latitude as number,
								longitude: request.longitude as number,
							}
						: undefined;
				const tasks: Array<
					Promise<{ answer?: string; results: WebSearchResultItem[] }>
				> = [
					fetchWikipediaTextSearchOnce(
						wikiLang,
						effectiveTextQuery,
						maxResults,
						fetchFn,
						signal,
					).then(async (primary) => {
						if (primary.length > 0 || wikiLang === "en") {
							return { results: primary };
						}
						const fallback = await fetchWikipediaTextSearchOnce(
							"en",
							effectiveTextQuery,
							maxResults,
							fetchFn,
							signal,
						);
						return { results: fallback };
					}),
					fetchDuckDuckGoInstantAnswer(
						effectiveTextQuery,
						maxResults,
						fetchFn,
						signal,
					),
					fetchNominatimSearch(
						effectiveTextQuery,
						acceptLanguage,
						maxResults,
						fetchFn,
						signal,
						originCoords,
					).then((results) => ({ results })),
				];

				const settled = await Promise.allSettled(tasks);
				let anyFulfilled = false;
				for (const entry of settled) {
					if (entry.status === "fulfilled") {
						anyFulfilled = true;
						if (!providerAnswer && entry.value.answer) {
							providerAnswer = entry.value.answer;
						}
						collectedResults.push(...entry.value.results);
					} else {
						errors.push(
							entry.reason instanceof Error
								? entry.reason.message
								: String(entry.reason),
						);
					}
				}
				if (!anyFulfilled && !location && collectedResults.length === 0) {
					throw new Error(
						`Public web search failed: ${errors.join("; ") || "unreachable upstream"}`,
					);
				}
			} else {
				try {
					let response: { answer?: string; results: WebSearchResultItem[] };
					switch (config.provider) {
						case "tavily":
							response = await searchTavily(
								baseUrl,
								apiKey,
								effectiveTextQuery,
								maxResults,
								domains,
								fetchFn,
								signal,
							);
							break;
						case "bocha":
							response = await searchBocha(
								baseUrl,
								apiKey,
								effectiveTextQuery,
								maxResults,
								domains,
								fetchFn,
								signal,
							);
							break;
						case "brave":
							response = await searchBrave(
								baseUrl,
								apiKey,
								effectiveTextQuery,
								maxResults,
								domains,
								acceptLanguage,
								fetchFn,
								signal,
							);
							break;
						case "serper":
							response = await searchSerper(
								baseUrl,
								apiKey,
								effectiveTextQuery,
								maxResults,
								domains,
								hl,
								fetchFn,
								signal,
							);
							break;
						case "exa":
							response = await searchExa(
								baseUrl,
								apiKey,
								effectiveTextQuery,
								maxResults,
								domains,
								fetchFn,
								signal,
							);
							break;
						case "searxng":
							response = await searchSearxng(
								baseUrl,
								apiKey,
								effectiveTextQuery,
								maxResults,
								domains,
								hl,
								fetchFn,
								signal,
							);
							break;
					}
					providerAnswer = response.answer;
					// Put explicit search provider results ahead of auxiliary geo landmarks when a query was supplied.
					if (rawQuery) {
						collectedResults.unshift(...response.results);
					} else {
						collectedResults.push(...response.results);
					}
				} catch (err) {
					if (!location && collectedResults.length === 0) {
						throw err;
					}
					errors.push(err instanceof Error ? err.message : String(err));
				}
			}
		}

		if (!location && collectedResults.length === 0 && errors.length > 0) {
			throw new Error(`Web search failed: ${errors.join("; ")}`);
		}

		const finalResults = deduplicateResults(
			collectedResults,
			domains,
			maxResults,
		);
		const displayQuery =
			effectiveTextQuery ||
			(hasLat && hasLon
				? `${(request.latitude as number).toFixed(6)}, ${(request.longitude as number).toFixed(6)}`
				: rawQuery);
		const synthesizedAnswer =
			providerAnswer ??
			(location
				? clipText(
						`Resolved location: ${location.displayName}${location.elevationMeters !== undefined ? ` (${location.elevationMeters} m)` : ""}`,
						MAX_ANSWER_CHARS,
					)
				: undefined);

		return {
			provider: config.provider,
			query: displayQuery,
			...(synthesizedAnswer ? { answer: synthesizedAnswer } : {}),
			...(location ? { location } : {}),
			results: finalResults,
		};
	} finally {
		cleanup();
	}
}
