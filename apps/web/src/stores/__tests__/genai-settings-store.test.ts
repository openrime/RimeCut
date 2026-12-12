import { describe, expect, it } from "bun:test";
import {
	GENAI_SETTINGS_DEFAULTS,
	migrateGenaiSettings,
} from "../genai-settings-store";

describe("GenAI settings migration", () => {
	it("preserves legacy Ark and OpenAI credentials", () => {
		const migrated = migrateGenaiSettings(
			{
				arkApiKey: "ark-secret",
				arkBaseUrl: "https://ark.example/api/v3",
				arkVideoModel: "seedance-endpoint",
				openaiApiKey: "openai-secret",
				openaiBaseUrl: "https://openai.example/v1",
				openaiImageModel: "gpt-image-1",
			},
			0,
		);

		expect(migrated.selectedVideoModel).toEqual({
			provider: "seedance",
			model: "seedance-endpoint",
		});
		expect(migrated.videoProviders.seedance).toEqual({
			apiKey: "ark-secret",
			baseUrl: "https://ark.example/api/v3",
			model: "seedance-endpoint",
		});
		expect(migrated.videoProviders["minimax-h3"]).toEqual({
			apiKey: "",
			baseUrl: "https://api.minimax.io",
			model: "MiniMax-H3",
		});
		expect(migrated.openaiImage).toEqual({
			apiKey: "openai-secret",
			baseUrl: "https://openai.example/v1",
			model: "gpt-image-1",
		});
	});

	it("uses defaults for absent or malformed state", () => {
		expect(migrateGenaiSettings(undefined, 0)).toEqual(GENAI_SETTINGS_DEFAULTS);
		expect(migrateGenaiSettings("bad", 0)).toEqual(GENAI_SETTINGS_DEFAULTS);
	});
});
