import type { AgentTool } from "rimeagent";
import { useAISettingsStore } from "@/stores/ai-settings-store";
import { runHostWebSearch } from "@/lib/ai/web-search-host";
import type {
	WebSearchRequest,
	WebSearchResponse,
} from "@/lib/ai/web-search-client";
import { READ_ANNOTATIONS } from "../annotations";

const ALLOWED_KEYS = new Set([
	"query",
	"latitude",
	"longitude",
	"radiusMeters",
	"language",
	"maxResults",
	"includeDomains",
]);

function resolveDefaultLanguage(): string | undefined {
	try {
		if (typeof localStorage !== "undefined") {
			const stored = localStorage.getItem("rimecut-locale");
			if (stored && stored !== "system") return stored;
		}
		if (typeof navigator !== "undefined" && navigator.language) {
			return navigator.language;
		}
	} catch {
		// Headless/server environments may omit browser globals.
	}
	return undefined;
}

function validateWebSearchArgs(rawArgs: unknown): WebSearchRequest {
	if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
		throw new Error("arguments must be an object.");
	}
	const args = rawArgs as Record<string, unknown>;
	for (const key of Object.keys(args)) {
		if (!ALLOWED_KEYS.has(key)) {
			throw new Error(`Unknown arguments.${key}.`);
		}
	}

	let query: string | undefined;
	if (args.query !== undefined) {
		if (typeof args.query !== "string" || !args.query.trim()) {
			throw new Error("arguments.query must be a nonempty string.");
		}
		query = args.query.trim();
	}

	const hasLat = args.latitude !== undefined;
	const hasLon = args.longitude !== undefined;
	if (hasLat !== hasLon) {
		throw new Error("Supply both latitude and longitude together.");
	}

	let latitude: number | undefined;
	let longitude: number | undefined;
	if (hasLat && hasLon) {
		if (
			typeof args.latitude !== "number" ||
			!Number.isFinite(args.latitude) ||
			args.latitude < -90 ||
			args.latitude > 90
		) {
			throw new Error("arguments.latitude is outside [-90, 90].");
		}
		if (
			typeof args.longitude !== "number" ||
			!Number.isFinite(args.longitude) ||
			args.longitude < -180 ||
			args.longitude > 180
		) {
			throw new Error("arguments.longitude is outside [-180, 180].");
		}
		latitude = args.latitude;
		longitude = args.longitude;
	}

	if (!query && latitude === undefined) {
		throw new Error(
			"Supply query, or supply latitude and longitude coordinates.",
		);
	}

	let radiusMeters: number | undefined;
	if (args.radiusMeters !== undefined) {
		if (
			typeof args.radiusMeters !== "number" ||
			!Number.isFinite(args.radiusMeters) ||
			args.radiusMeters < 50 ||
			args.radiusMeters > 50_000
		) {
			throw new Error("arguments.radiusMeters must be between 50 and 50000.");
		}
		radiusMeters = Math.round(args.radiusMeters);
	}

	let language: string | undefined;
	if (args.language !== undefined) {
		if (typeof args.language !== "string" || !args.language.trim()) {
			throw new Error("arguments.language must be a nonempty string.");
		}
		language = args.language.trim();
	} else if (!query && latitude !== undefined) {
		language = resolveDefaultLanguage();
	}

	let maxResults: number | undefined;
	if (args.maxResults !== undefined) {
		if (
			typeof args.maxResults !== "number" ||
			!Number.isFinite(args.maxResults) ||
			args.maxResults < 1 ||
			args.maxResults > 10
		) {
			throw new Error("arguments.maxResults must be between 1 and 10.");
		}
		maxResults = Math.round(args.maxResults);
	}

	let includeDomains: string[] | undefined;
	if (args.includeDomains !== undefined) {
		if (
			!Array.isArray(args.includeDomains) ||
			args.includeDomains.length > 8 ||
			args.includeDomains.some(
				(d) => typeof d !== "string" || d.trim().length === 0,
			)
		) {
			throw new Error(
				"arguments.includeDomains must be an array of up to 8 nonempty domain strings.",
			);
		}
		includeDomains = args.includeDomains.map((d) => d.trim());
	}

	return {
		...(query !== undefined ? { query } : {}),
		...(latitude !== undefined ? { latitude } : {}),
		...(longitude !== undefined ? { longitude } : {}),
		...(radiusMeters !== undefined ? { radiusMeters } : {}),
		...(language !== undefined ? { language } : {}),
		...(maxResults !== undefined ? { maxResults } : {}),
		...(includeDomains !== undefined ? { includeDomains } : {}),
	};
}

function formatWebSearchMessage(response: WebSearchResponse): string {
	const lines: string[] = [
		`Web search (${response.provider}) for "${response.query}":`,
	];

	if (response.location) {
		const loc = response.location;
		const extras: string[] = [];
		if (loc.category || loc.type) {
			extras.push([loc.category, loc.type].filter(Boolean).join("/"));
		}
		if (loc.elevationMeters !== undefined) {
			extras.push(`${loc.elevationMeters} m`);
		}
		if (loc.wikipedia) {
			extras.push(`wiki:${loc.wikipedia}`);
		}
		lines.push(
			`Location (${loc.latitude}, ${loc.longitude}): ${loc.displayName}${extras.length > 0 ? ` [${extras.join(" · ")}]` : ""}`,
		);
	}

	if (
		response.answer &&
		(!response.location ||
			!response.answer.includes(response.location.displayName))
	) {
		lines.push(`Summary: ${response.answer}`);
	}

	if (response.results.length === 0) {
		if (!response.location) {
			lines.push(
				`No results found for "${response.query}". Try broader or alternative search terms.`,
			);
		}
		return lines.join("\n");
	}

	for (let i = 0; i < response.results.length; i++) {
		const item = response.results[i];
		const tags: string[] = [];
		if (item.distanceMeters !== undefined) {
			tags.push(`${item.distanceMeters} m`);
		}
		if (item.source) {
			tags.push(item.source);
		}
		if (item.publishedDate) {
			tags.push(item.publishedDate);
		}
		lines.push(
			`${i + 1}. ${item.title}${tags.length > 0 ? ` (${tags.join(" · ")})` : ""}`,
		);
		lines.push(`   ${item.url}`);
		if (item.snippet) {
			lines.push(`   ${item.snippet}`);
		}
	}

	return lines.join("\n");
}

export function createWebSearchTool(): AgentTool {
	return {
		name: "web_search",
		annotations: READ_ANNOTATIONS,
		description:
			"Search the web or look up geographic places, landmarks, addresses, and context from GNSS coordinates. " +
			"Supports natural-language queries, reverse-geocoding + nearby landmark discovery via (latitude, longitude), " +
			"or both together (e.g. call get_media_gnss first to read a video clip's GPS coordinates, then call web_search with latitude/longitude and an optional query). " +
			"Uses the Web Search provider configured in AI Settings (works out of the box in Auto mode; never uploads project media).",
		parameters: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description:
						"Search query keywords or question. Optional when latitude and longitude are supplied for reverse-geocoding and nearby landmark lookup.",
				},
				latitude: {
					type: "number",
					minimum: -90,
					maximum: 90,
					description:
						"WGS84 latitude in decimal degrees (-90 to 90), e.g. from get_media_gnss. Must be provided together with longitude.",
				},
				longitude: {
					type: "number",
					minimum: -180,
					maximum: 180,
					description:
						"WGS84 longitude in decimal degrees (-180 to 180), e.g. from get_media_gnss. Must be provided together with latitude.",
				},
				radiusMeters: {
					type: "number",
					minimum: 50,
					maximum: 50000,
					description:
						"Search radius in meters around (latitude, longitude) for nearby landmarks and points of interest (50-50000, default 2000).",
				},
				language: {
					type: "string",
					description:
						'Preferred result language code (e.g. "zh-CN", "en", "ja").',
				},
				maxResults: {
					type: "number",
					minimum: 1,
					maximum: 10,
					description: "Maximum number of results to return (1-10, default 5).",
				},
				includeDomains: {
					type: "array",
					items: { type: "string" },
					description:
						'Optional domain filter list (e.g. ["wikipedia.org", "openstreetmap.org"]).',
				},
			},
			required: [],
			additionalProperties: false,
		},
		async execute(rawArgs) {
			try {
				const request = validateWebSearchArgs(rawArgs);
				const config = useAISettingsStore.getState().getWebSearchConfig();
				if (!config.enabled) {
					return {
						success: false,
						message:
							"Web search is disabled in AI Settings. Ask the user to enable Web Search in the Agent Settings panel.",
					};
				}
				const response = await runHostWebSearch(request, config);
				return {
					success: true,
					message: formatWebSearchMessage(response),
					data: {
						provider: response.provider,
						query: response.query,
						resultCount: response.results.length,
						...(response.answer !== undefined
							? { answer: response.answer }
							: {}),
						...(response.location !== undefined
							? { location: response.location }
							: {}),
						results: response.results,
					},
				};
			} catch (error) {
				return {
					success: false,
					message:
						error instanceof Error ? error.message : "Web search failed.",
				};
			}
		},
	};
}
