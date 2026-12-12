import { create } from "zustand";
import { persist } from "zustand/middleware";
import type {
	VideoCredentials,
	VideoProviderId,
} from "@/lib/genai/video/types";

export interface VideoModelSelection {
	provider: VideoProviderId;
	model: string;
}

export interface PersistedGenaiSettings {
	selectedVideoModel: VideoModelSelection;
	videoProviders: Record<VideoProviderId, VideoCredentials>;
	openaiImage: VideoCredentials;
}

interface GenaiSettingsState extends PersistedGenaiSettings {
	setSelectedVideoProvider: (provider: VideoProviderId) => void;
	setVideoProvider: (
		provider: VideoProviderId,
		patch: Partial<VideoCredentials>,
	) => void;
	clearVideoProvider: (provider: VideoProviderId) => void;
	setOpenAIImage: (patch: Partial<VideoCredentials>) => void;
	clearOpenAIImage: () => void;
	getVideoCredentials: (provider: VideoProviderId) => VideoCredentials;
	getSelectedVideoCredentials: () => {
		provider: VideoProviderId;
		credentials: VideoCredentials;
	};
}

const SEEDANCE_DEFAULTS: VideoCredentials = {
	apiKey: "",
	baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
	model: "doubao-seedance-1-0-pro-250528",
};

const MINIMAX_H3_DEFAULTS: VideoCredentials = {
	apiKey: "",
	baseUrl: "https://api.minimax.io",
	model: "MiniMax-H3",
};

const OPENAI_IMAGE_DEFAULTS: VideoCredentials = {
	apiKey: "",
	baseUrl: "https://api.openai.com/v1",
	model: "gpt-image-1",
};

export const GENAI_SETTINGS_DEFAULTS: PersistedGenaiSettings = {
	selectedVideoModel: {
		provider: "seedance",
		model: SEEDANCE_DEFAULTS.model,
	},
	videoProviders: {
		seedance: SEEDANCE_DEFAULTS,
		"minimax-h3": MINIMAX_H3_DEFAULTS,
	},
	openaiImage: OPENAI_IMAGE_DEFAULTS,
};

interface LegacyGenaiSettings {
	arkApiKey?: unknown;
	arkBaseUrl?: unknown;
	arkVideoModel?: unknown;
	openaiApiKey?: unknown;
	openaiBaseUrl?: unknown;
	openaiImageModel?: unknown;
}

function stringOr(value: unknown, fallback: string): string {
	return typeof value === "string" ? value : fallback;
}

export function migrateGenaiSettings(
	persistedState: unknown,
	version: number,
): PersistedGenaiSettings {
	if (
		version >= 1 &&
		typeof persistedState === "object" &&
		persistedState !== null &&
		"videoProviders" in persistedState
	) {
		return persistedState as PersistedGenaiSettings;
	}
	if (typeof persistedState !== "object" || persistedState === null) {
		return GENAI_SETTINGS_DEFAULTS;
	}
	const legacy = persistedState as LegacyGenaiSettings;
	const seedance = {
		apiKey: stringOr(legacy.arkApiKey, SEEDANCE_DEFAULTS.apiKey),
		baseUrl: stringOr(legacy.arkBaseUrl, SEEDANCE_DEFAULTS.baseUrl),
		model: stringOr(legacy.arkVideoModel, SEEDANCE_DEFAULTS.model),
	};
	return {
		selectedVideoModel: { provider: "seedance", model: seedance.model },
		videoProviders: {
			seedance,
			"minimax-h3": { ...MINIMAX_H3_DEFAULTS },
		},
		openaiImage: {
			apiKey: stringOr(legacy.openaiApiKey, OPENAI_IMAGE_DEFAULTS.apiKey),
			baseUrl: stringOr(legacy.openaiBaseUrl, OPENAI_IMAGE_DEFAULTS.baseUrl),
			model: stringOr(legacy.openaiImageModel, OPENAI_IMAGE_DEFAULTS.model),
		},
	};
}

export const useGenaiSettingsStore = create<GenaiSettingsState>()(
	persist(
		(set, get) => ({
			...GENAI_SETTINGS_DEFAULTS,
			setSelectedVideoProvider: (provider) =>
				set((state) => ({
					selectedVideoModel: {
						provider,
						model: state.videoProviders[provider].model,
					},
				})),
			setVideoProvider: (provider, patch) =>
				set((state) => {
					const credentials = {
						...state.videoProviders[provider],
						...patch,
					};
					return {
						videoProviders: {
							...state.videoProviders,
							[provider]: credentials,
						},
						...(state.selectedVideoModel.provider === provider
							? {
									selectedVideoModel: {
										provider,
										model: credentials.model,
									},
								}
							: {}),
					};
				}),
			clearVideoProvider: (provider) =>
				get().setVideoProvider(provider, {
					apiKey: "",
					baseUrl:
						provider === "seedance"
							? SEEDANCE_DEFAULTS.baseUrl
							: MINIMAX_H3_DEFAULTS.baseUrl,
					model:
						provider === "seedance"
							? SEEDANCE_DEFAULTS.model
							: MINIMAX_H3_DEFAULTS.model,
				}),
			setOpenAIImage: (patch) =>
				set((state) => ({
					openaiImage: { ...state.openaiImage, ...patch },
				})),
			clearOpenAIImage: () =>
				set({ openaiImage: { ...OPENAI_IMAGE_DEFAULTS } }),
			getVideoCredentials: (provider) => get().videoProviders[provider],
			getSelectedVideoCredentials: () => {
				const state = get();
				const provider = state.selectedVideoModel.provider;
				return { provider, credentials: state.videoProviders[provider] };
			},
		}),
		{
			name: "genai-settings",
			version: 1,
			migrate: migrateGenaiSettings,
			partialize: (state): PersistedGenaiSettings => ({
				selectedVideoModel: state.selectedVideoModel,
				videoProviders: state.videoProviders,
				openaiImage: state.openaiImage,
			}),
		},
	),
);
