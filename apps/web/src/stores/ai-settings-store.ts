import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ExpertRole } from "@/lib/ai/roles/expert-roles";
import {
	isWebSearchProvider,
	type WebSearchConfig,
	type WebSearchProvider,
} from "@/lib/ai/web-search-client";
import type { LLMProvider } from "rimeagent";

export type { WebSearchConfig, WebSearchProvider };

export interface RoleLLMOverride {
	enabled: boolean;
	provider: LLMProvider;
	baseUrl: string;
	apiKey: string;
	model: string;
	contextLength?: number;
}

interface LLMConfigPatch {
	provider?: LLMProvider;
	baseUrl?: string;
	apiKey?: string;
	model?: string;
	contextLength?: number | null;
}

function normalizeContextLength(
	value: number | null | undefined,
): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 2) {
		return value;
	}
	return undefined;
}

interface AISettingsState {
	llmProvider: LLMProvider;
	llmBaseUrl: string;
	llmApiKey: string;
	llmModel: string;
	llmContextLength?: number;
	webSearchEnabled: boolean;
	webSearchProvider: WebSearchProvider;
	webSearchBaseUrl: string;
	webSearchApiKey: string;
	roleOverrides: Partial<Record<ExpertRole, RoleLLMOverride>>;
	setLLMConfig: (config: LLMConfigPatch) => void;
	setWebSearchConfig: (config: Partial<WebSearchConfig>) => void;
	resetLLMConfig: () => void;
	toggleRoleOverride: (role: ExpertRole, enabled: boolean) => void;
	setRoleOverrideConfig: (role: ExpertRole, config: LLMConfigPatch) => void;
	resetRoleOverride: (role: ExpertRole) => void;
	getConfigForRole: (role: ExpertRole) => {
		provider: LLMProvider;
		baseUrl: string;
		apiKey: string;
		model: string;
		contextLength?: number;
	};
	getWebSearchConfig: () => WebSearchConfig;
}

const DEFAULTS = {
	llmProvider: "openai" as LLMProvider,
	llmBaseUrl: "https://api.openai.com/v1",
	llmApiKey: "",
	llmModel: "gpt-4.1",
	llmContextLength: undefined as number | undefined,
	webSearchEnabled: true,
	webSearchProvider: "auto" as WebSearchProvider,
	webSearchBaseUrl: "",
	webSearchApiKey: "",
};

export const useAISettingsStore = create<AISettingsState>()(
	persist(
		(set, get) => ({
			...DEFAULTS,
			roleOverrides: {},
			setLLMConfig: (config) =>
				set((state) => ({
					llmProvider: config.provider ?? state.llmProvider,
					llmBaseUrl: config.baseUrl ?? state.llmBaseUrl,
					llmApiKey: config.apiKey ?? state.llmApiKey,
					llmModel: config.model ?? state.llmModel,
					llmContextLength:
						"contextLength" in config
							? normalizeContextLength(config.contextLength)
							: state.llmContextLength,
				})),
			setWebSearchConfig: (config) =>
				set((state) => ({
					webSearchEnabled:
						typeof config.enabled === "boolean"
							? config.enabled
							: state.webSearchEnabled,
					webSearchProvider: isWebSearchProvider(config.provider)
						? config.provider
						: state.webSearchProvider,
					webSearchBaseUrl:
						typeof config.baseUrl === "string"
							? config.baseUrl
							: state.webSearchBaseUrl,
					webSearchApiKey:
						typeof config.apiKey === "string"
							? config.apiKey
							: state.webSearchApiKey,
				})),
			resetLLMConfig: () => set({ ...DEFAULTS, roleOverrides: {} }),
			toggleRoleOverride: (role, enabled) =>
				set((state) => {
					const existing = state.roleOverrides[role];
					return {
						roleOverrides: {
							...state.roleOverrides,
							[role]: {
								enabled,
								provider: existing?.provider ?? state.llmProvider,
								baseUrl: existing?.baseUrl ?? state.llmBaseUrl,
								apiKey: existing?.apiKey ?? state.llmApiKey,
								model: existing?.model ?? state.llmModel,
								contextLength: existing
									? existing.contextLength
									: state.llmContextLength,
							},
						},
					};
				}),
			setRoleOverrideConfig: (role, config) =>
				set((state) => {
					const existing = state.roleOverrides[role];
					if (!existing?.enabled) return state;
					return {
						roleOverrides: {
							...state.roleOverrides,
							[role]: {
								...existing,
								provider: config.provider ?? existing.provider,
								baseUrl: config.baseUrl ?? existing.baseUrl,
								apiKey: config.apiKey ?? existing.apiKey,
								model: config.model ?? existing.model,
								contextLength:
									"contextLength" in config
										? normalizeContextLength(config.contextLength)
										: existing.contextLength,
							},
						},
					};
				}),
			resetRoleOverride: (role) =>
				set((state) => {
					const { [role]: _, ...rest } = state.roleOverrides;
					return { roleOverrides: rest };
				}),
			getConfigForRole: (role) => {
				const state = get();
				const override = state.roleOverrides[role];
				if (override?.enabled) {
					const contextLength = normalizeContextLength(override.contextLength);
					return {
						provider: override.provider,
						baseUrl: override.baseUrl,
						apiKey: override.apiKey,
						model: override.model,
						...(contextLength === undefined ? {} : { contextLength }),
					};
				}
				const contextLength = normalizeContextLength(state.llmContextLength);
				return {
					provider: state.llmProvider,
					baseUrl: state.llmBaseUrl,
					apiKey: state.llmApiKey,
					model: state.llmModel,
					...(contextLength === undefined ? {} : { contextLength }),
				};
			},
			getWebSearchConfig: () => {
				const state = get();
				return {
					enabled: state.webSearchEnabled !== false,
					provider: isWebSearchProvider(state.webSearchProvider)
						? state.webSearchProvider
						: "auto",
					baseUrl:
						typeof state.webSearchBaseUrl === "string"
							? state.webSearchBaseUrl
							: "",
					apiKey:
						typeof state.webSearchApiKey === "string"
							? state.webSearchApiKey
							: "",
				};
			},
		}),
		{
			name: "ai-settings",
			partialize: (state) => ({
				llmProvider: state.llmProvider,
				llmBaseUrl: state.llmBaseUrl,
				llmApiKey: state.llmApiKey,
				llmModel: state.llmModel,
				llmContextLength: state.llmContextLength,
				webSearchEnabled: state.webSearchEnabled,
				webSearchProvider: state.webSearchProvider,
				webSearchBaseUrl: state.webSearchBaseUrl,
				webSearchApiKey: state.webSearchApiKey,
				roleOverrides: state.roleOverrides,
			}),
		},
	),
);
