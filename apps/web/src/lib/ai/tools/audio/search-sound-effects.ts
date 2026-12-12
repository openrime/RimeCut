import type { AgentTool } from "rimeagent";
import { READ_ANNOTATIONS } from "../annotations";
import { useFreesoundSettingsStore } from "@/stores/freesound-settings-store";
import { useSoundsStore } from "@/stores/sounds-store";
import {
	FreesoundApiKeyMissingError,
	searchFreesoundEffects,
} from "@/lib/sounds/freesound";
import type { SoundEffect } from "@/lib/sounds/types";

const MIN_RESULTS = 1;
const MAX_RESULTS = 30;
const DEFAULT_RESULTS = 10;

function clampMaxResults(raw: unknown): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_RESULTS;
	if (raw < MIN_RESULTS) return MIN_RESULTS;
	if (raw > MAX_RESULTS) return MAX_RESULTS;
	return Math.floor(raw);
}

function truncateDescription(desc: string): string {
	if (desc.length <= 200) return desc;
	return `${desc.slice(0, 200)}...`;
}

function formatSoundLine(sound: SoundEffect, index: number): string {
	const bits: string[] = [`${index + 1}. [${sound.id}] "${sound.name}"`];
	bits.push(`${sound.duration.toFixed(1)}s`);
	bits.push(`by ${sound.username}`);
	bits.push(sound.license);
	const line = bits.join(" · ");
	const desc = truncateDescription(sound.description ?? "").trim();
	return desc ? `${line}\n   ${desc}` : line;
}

/**
 * `search_sound_effects` — natural-language search on Freesound.org via the
 * user's BYOK API key (see `freesound-settings-store`). Mirrors the
 * reference `search_sounds` MCP tool (johnkimdw/freesound-mcp-server):
 * no server-side genre/license filters, agent decides ranking.
 *
 * The results are ALSO written back into `useSoundsStore.searchResults` so
 * `add_sound_to_timeline` can resolve IDs synchronously without a second
 * HTTP round-trip, and so the Sounds panel visualizes what the agent found.
 */
export function createSearchSoundEffectsTool(): AgentTool {
	return {
		name: "search_sound_effects",
		annotations: READ_ANNOTATIONS,
		description:
			"Search Freesound.org for sound effects, ambience, and music loops. " +
			"Returns a numbered list of candidates with their Freesound id, name, " +
			"duration, uploader, and license. Feed a returned id into " +
			"add_sound_to_timeline to insert it onto an audio track. " +
			"Uses the user's BYOK Freesound key (Sounds panel → gear icon).",
		parameters: {
			type: "object",
			properties: {
				query: {
					type: "string",
					description:
						'Natural-language search terms (e.g. "thunderstorm", "sci-fi UI beep", "piano loop").',
				},
				maxResults: {
					type: "number",
					description: `Number of results to return, ${MIN_RESULTS}-${MAX_RESULTS} (default ${DEFAULT_RESULTS}).`,
				},
			},
			required: ["query"],
		},
		async execute(args) {
			const query = (args.query as string | undefined)?.trim();
			if (!query) {
				return {
					success: false,
					message: "Provide a non-empty search query.",
				};
			}

			const apiKey = useFreesoundSettingsStore.getState().apiKey;
			if (!apiKey.trim()) {
				return {
					success: false,
					message:
						"Freesound API key is not set. Ask the user to open the Sounds panel and paste a key from https://freesound.org/apiv2/apply/ into the gear-icon popover.",
				};
			}

			const pageSize = clampMaxResults(args.maxResults);
			try {
				const data = await searchFreesoundEffects({
					apiKey,
					query,
					pageSize,
					sort: "score",
					filtersMode: "none",
				});

				// Populate the panel store so the UI reflects the agent's search
				// and the follow-up `add_sound_to_timeline` can resolve without
				// re-hitting the network.
				const soundsStore = useSoundsStore.getState();
				soundsStore.setSearchQuery({ query });
				soundsStore.setSearchResults({ results: data.results });
				soundsStore.setLastSearchQuery({ query });
				soundsStore.setHasNextPage({ hasNext: !!data.next });
				soundsStore.setTotalCount({ count: data.count });
				soundsStore.setCurrentPage({ page: 1 });

				if (data.results.length === 0) {
					return {
						success: true,
						message: `No sounds found for "${query}". Try broader or different terms.`,
					};
				}

				const lines = [
					`Freesound results for "${query}" (${data.results.length} of ${data.count} total):`,
					...data.results.map((sound, i) => formatSoundLine(sound, i)),
					"",
					"Call add_sound_to_timeline with the numeric id in brackets to insert one.",
				];

				return {
					success: true,
					message: lines.join("\n"),
					data: {
						query,
						totalFound: data.count,
						returned: data.results.length,
						soundIds: data.results.map((s) => s.id),
					},
				};
			} catch (err) {
				if (err instanceof FreesoundApiKeyMissingError) {
					return { success: false, message: err.message };
				}
				return {
					success: false,
					message:
						err instanceof Error
							? err.message
							: "Freesound search failed for an unknown reason.",
				};
			}
		},
	};
}
