"use client";

import { useState } from "react";
import {
	useAISettingsStore,
	type RoleLLMOverride,
	type WebSearchProvider,
} from "@/stores/ai-settings-store";
import { WEB_SEARCH_PROVIDER_DEFAULTS } from "@/lib/ai/web-search-client";
import { resolveModelContextLength } from "@/lib/ai/context/context-management";
import { EXPERT_ROLES, type ExpertRole } from "@/lib/ai/roles/expert-roles";
import type { LLMProvider } from "rimeagent";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { ViewIcon, ViewOffIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { useT } from "@/lib/i18n";

const OVERRIDABLE_ROLES = (Object.keys(EXPERT_ROLES) as ExpertRole[]).filter(
	(r) => r !== "director",
);

export const CONTEXT_WINDOW_PRESETS = [
	{ value: 8_192, label: "8K (8,192)" },
	{ value: 16_384, label: "16K (16,384)" },
	{ value: 32_768, label: "32K (32,768)" },
	{ value: 64_000, label: "64K (64,000)" },
	{ value: 128_000, label: "128K (128,000)" },
	{ value: 200_000, label: "200K (200,000)" },
	{ value: 256_000, label: "256K (256,000)" },
	{ value: 512_000, label: "512K (512,000)" },
	{ value: 1_000_000, label: "1M (1,000,000)" },
	{ value: 2_000_000, label: "2M (2,000,000)" },
] as const;

const MIN_CUSTOM_CONTEXT_TOKENS = 1_024;
const DEFAULT_FALLBACK_CONTEXT_TOKENS = 32_768;

function formatCompactTokens(tokens: number): string {
	if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) {
		return `${tokens / 1_000_000}M`;
	}
	if (tokens === 8_192) return "8K";
	if (tokens === 16_384) return "16K";
	if (tokens === 32_768) return "32K";
	if (tokens >= 1_000 && tokens % 1_000 === 0) {
		return `${tokens / 1_000}K`;
	}
	return String(tokens);
}

const PROVIDER_OPTIONS: {
	value: LLMProvider;
	label: string;
	labelKey?: string;
	defaultUrl: string;
	defaultModel: string;
}[] = [
	{
		value: "openai",
		label: "OpenAI",
		defaultUrl: "https://api.openai.com/v1",
		defaultModel: "gpt-4.1",
	},
	{
		value: "anthropic",
		label: "Anthropic",
		defaultUrl: "https://api.anthropic.com",
		defaultModel: "claude-sonnet-4-20250514",
	},
	{
		value: "deepseek",
		label: "DeepSeek",
		defaultUrl: "https://api.deepseek.com/v1",
		defaultModel: "deepseek-chat",
	},
	{
		value: "local",
		label: "Local",
		labelKey: "agent.settings.provider_local",
		defaultUrl: "http://localhost:11434/v1",
		defaultModel: "llama3",
	},
	{
		value: "custom",
		label: "Custom",
		labelKey: "agent.settings.provider_custom",
		defaultUrl: "",
		defaultModel: "",
	},
];

const WEB_SEARCH_PROVIDER_OPTIONS: {
	value: WebSearchProvider;
	label: string;
	labelKey?: string;
	keyPlaceholder?: string;
	optionalKey?: boolean;
}[] = [
	{
		value: "auto",
		label: "Auto (Free · OSM & Wikipedia)",
		labelKey: "agent.settings.web_search_provider_auto",
	},
	{
		value: "tavily",
		label: "Tavily",
		keyPlaceholder: "tvly-...",
	},
	{
		value: "bocha",
		label: "Bocha",
		keyPlaceholder: "sk-...",
	},
	{
		value: "brave",
		label: "Brave Search",
		keyPlaceholder: "BSA...",
	},
	{
		value: "serper",
		label: "Serper",
		keyPlaceholder: "gl-...",
	},
	{
		value: "exa",
		label: "Exa",
		keyPlaceholder: "exa-...",
	},
	{
		value: "searxng",
		label: "SearXNG",
		optionalKey: true,
	},
];

function LLMConfigFields({
	prefix,
	provider,
	baseUrl,
	apiKey,
	model,
	contextLength,
	onProviderChange,
	onBaseUrlChange,
	onApiKeyChange,
	onModelChange,
	onContextLengthChange,
}: {
	prefix: string;
	provider: LLMProvider;
	baseUrl: string;
	apiKey: string;
	model: string;
	contextLength?: number;
	onProviderChange: (v: LLMProvider) => void;
	onBaseUrlChange: (v: string) => void;
	onApiKeyChange: (v: string) => void;
	onModelChange: (v: string) => void;
	onContextLengthChange: (v: number | undefined) => void;
}) {
	const t = useT("editor.panels");
	const [showKey, setShowKey] = useState(false);
	const isPresetValue =
		contextLength !== undefined &&
		CONTEXT_WINDOW_PRESETS.some((preset) => preset.value === contextLength);
	const [customMode, setCustomMode] = useState(
		contextLength !== undefined && !isPresetValue,
	);

	const autoTokens =
		resolveModelContextLength({ provider, model }) ??
		DEFAULT_FALLBACK_CONTEXT_TOKENS;

	const selectValue =
		customMode || (contextLength !== undefined && !isPresetValue)
			? "custom"
			: contextLength === undefined
				? "auto"
				: String(contextLength);

	const autoLabel = t("agent.settings.context_window_auto", {
		tokens: formatCompactTokens(autoTokens),
	});
	const matchedPreset = CONTEXT_WINDOW_PRESETS.find(
		(preset) => preset.value === contextLength,
	);
	const selectedContextLabel =
		selectValue === "auto"
			? autoLabel
			: selectValue === "custom"
				? t("agent.settings.context_window_custom")
				: (matchedPreset?.label ?? autoLabel);

	const handleProviderChange = (v: LLMProvider) => {
		onProviderChange(v);
		const opt = PROVIDER_OPTIONS.find((o) => o.value === v);
		if (opt) {
			onBaseUrlChange(opt.defaultUrl);
			onModelChange(opt.defaultModel);
		}
	};

	const handleContextSelectChange = (value: string) => {
		if (value === "auto") {
			setCustomMode(false);
			onContextLengthChange(undefined);
			return;
		}
		if (value === "custom") {
			setCustomMode(true);
			if (contextLength === undefined) {
				onContextLengthChange(autoTokens);
			}
			return;
		}
		const parsed = Number.parseInt(value, 10);
		if (Number.isSafeInteger(parsed) && parsed >= MIN_CUSTOM_CONTEXT_TOKENS) {
			setCustomMode(false);
			onContextLengthChange(parsed);
		}
	};

	const commitCustomContextLength = (raw: string) => {
		const trimmed = raw.trim();
		if (!trimmed) {
			setCustomMode(false);
			onContextLengthChange(undefined);
			return;
		}
		const parsed = Number.parseInt(trimmed, 10);
		if (Number.isSafeInteger(parsed) && parsed >= MIN_CUSTOM_CONTEXT_TOKENS) {
			onContextLengthChange(parsed);
		}
	};

	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-col gap-1">
				<Label htmlFor={`${prefix}-provider`} className="text-xs">
					{t("agent.settings.provider")}
				</Label>
				<Select
					value={provider}
					onValueChange={(v) => handleProviderChange(v as LLMProvider)}
				>
					<SelectTrigger id={`${prefix}-provider`} className="h-7 text-xs">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{PROVIDER_OPTIONS.map((opt) => (
							<SelectItem key={opt.value} value={opt.value} className="text-xs">
								{opt.labelKey ? t(opt.labelKey) : opt.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>

			<div className="flex flex-col gap-1">
				<Label htmlFor={`${prefix}-base-url`} className="text-xs">
					{t("agent.settings.base_url")}
				</Label>
				<Input
					id={`${prefix}-base-url`}
					key={`${prefix}-base-url-${provider}`}
					defaultValue={baseUrl}
					placeholder={t("agent.settings.provider_placeholder")}
					onBlur={(e) => onBaseUrlChange(e.target.value)}
					className="h-7 text-xs"
				/>
			</div>

			<div className="flex flex-col gap-1">
				<Label htmlFor={`${prefix}-api-key`} className="text-xs">
					{t("agent.settings.api_key")}
				</Label>
				<div className="relative">
					<Input
						id={`${prefix}-api-key`}
						type={showKey ? "text" : "password"}
						defaultValue={apiKey}
						placeholder={provider === "anthropic" ? "sk-ant-..." : "sk-..."}
						onBlur={(e) => onApiKeyChange(e.target.value)}
						className="h-7 pr-8 text-xs"
					/>
					<Button
						variant="ghost"
						size="icon"
						className="absolute right-0 top-0 h-7 w-8"
						onClick={() => setShowKey((s) => !s)}
						aria-label={
							showKey
								? t("agent.settings.hide_api_key")
								: t("agent.settings.show_api_key")
						}
						title={
							showKey
								? t("agent.settings.hide_api_key")
								: t("agent.settings.show_api_key")
						}
					>
						<HugeiconsIcon
							icon={showKey ? ViewOffIcon : ViewIcon}
							className="size-3.5"
						/>
					</Button>
				</div>
			</div>

			<div className="flex flex-col gap-1">
				<Label htmlFor={`${prefix}-model`} className="text-xs">
					{t("agent.settings.model")}
				</Label>
				<Input
					id={`${prefix}-model`}
					key={`${prefix}-model-${provider}`}
					defaultValue={model}
					placeholder={t("agent.settings.model_placeholder")}
					onBlur={(e) => onModelChange(e.target.value)}
					className="h-7 text-xs"
				/>
			</div>

			<div className="flex flex-col gap-1.5">
				<Label htmlFor={`${prefix}-context-window`} className="text-xs">
					{t("agent.settings.context_window")}
				</Label>
				<Select value={selectValue} onValueChange={handleContextSelectChange}>
					<SelectTrigger
						id={`${prefix}-context-window`}
						className="h-7 text-xs"
					>
						<SelectValue>{selectedContextLabel}</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="auto" className="text-xs">
							{autoLabel}
						</SelectItem>
						{CONTEXT_WINDOW_PRESETS.map((preset) => (
							<SelectItem
								key={preset.value}
								value={String(preset.value)}
								className="text-xs"
							>
								{preset.label}
							</SelectItem>
						))}
						<SelectItem value="custom" className="text-xs">
							{t("agent.settings.context_window_custom")}
						</SelectItem>
					</SelectContent>
				</Select>
				{selectValue === "custom" && (
					<Input
						id={`${prefix}-context-window-custom`}
						key={`${prefix}-context-window-custom-${contextLength ?? "auto"}`}
						type="number"
						min={MIN_CUSTOM_CONTEXT_TOKENS}
						step={1024}
						defaultValue={contextLength ?? autoTokens}
						placeholder={t("agent.settings.context_window_custom_placeholder")}
						aria-label={t("agent.settings.context_window_custom_placeholder")}
						onBlur={(e) => commitCustomContextLength(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter") {
								e.currentTarget.blur();
							}
						}}
						className="h-7 text-xs"
					/>
				)}
			</div>
		</div>
	);
}

function RoleOverrideItem({ role }: { role: ExpertRole }) {
	const roleOverrides = useAISettingsStore((s) => s.roleOverrides);
	const toggleRoleOverride = useAISettingsStore((s) => s.toggleRoleOverride);
	const setRoleOverrideConfig = useAISettingsStore(
		(s) => s.setRoleOverrideConfig,
	);

	const override: RoleLLMOverride | undefined = roleOverrides[role];
	const t = useT("editor.panels");
	const enabled = override?.enabled ?? false;

	return (
		<div className="flex flex-col gap-2 rounded-md border p-2">
			<div className="flex items-center justify-between gap-2">
				<div className="min-w-0 flex-1">
					<div className="truncate text-xs font-medium">
						{t(`agent.roles.${role}.name`)}
					</div>
					<div className="text-muted-foreground truncate text-[10px]">
						{t(`agent.roles.${role}.description`)}
					</div>
				</div>
				<Switch
					checked={enabled}
					onCheckedChange={(checked) => toggleRoleOverride(role, checked)}
					aria-label={t("agent.settings.role_override_toggle", {
						role: t(`agent.roles.${role}.name`),
					})}
					className="shrink-0"
				/>
			</div>
			{enabled && override && (
				<div className="border-muted mt-1 border-t pt-2">
					<LLMConfigFields
						prefix={`role-${role}`}
						provider={override.provider}
						baseUrl={override.baseUrl}
						apiKey={override.apiKey}
						model={override.model}
						contextLength={override.contextLength}
						onProviderChange={(v) =>
							setRoleOverrideConfig(role, { provider: v })
						}
						onBaseUrlChange={(v) => setRoleOverrideConfig(role, { baseUrl: v })}
						onApiKeyChange={(v) => setRoleOverrideConfig(role, { apiKey: v })}
						onModelChange={(v) => setRoleOverrideConfig(role, { model: v })}
						onContextLengthChange={(v) =>
							setRoleOverrideConfig(role, { contextLength: v })
						}
					/>
				</div>
			)}
			{!enabled && (
				<div className="text-muted-foreground text-[10px]">
					{t("agent.settings.using_default")}
				</div>
			)}
		</div>
	);
}

function WebSearchSettingsSection() {
	const webSearchEnabled = useAISettingsStore((s) => s.webSearchEnabled);
	const webSearchProvider = useAISettingsStore((s) => s.webSearchProvider);
	const webSearchBaseUrl = useAISettingsStore((s) => s.webSearchBaseUrl);
	const webSearchApiKey = useAISettingsStore((s) => s.webSearchApiKey);
	const setWebSearchConfig = useAISettingsStore((s) => s.setWebSearchConfig);
	const [showKey, setShowKey] = useState(false);
	const t = useT("editor.panels");

	const selectedOption = WEB_SEARCH_PROVIDER_OPTIONS.find(
		(opt) => opt.value === webSearchProvider,
	);
	const defaultBaseUrl =
		WEB_SEARCH_PROVIDER_DEFAULTS[webSearchProvider]?.defaultUrl ?? "";

	const handleProviderChange = (nextProvider: WebSearchProvider) => {
		setWebSearchConfig({
			provider: nextProvider,
			baseUrl: WEB_SEARCH_PROVIDER_DEFAULTS[nextProvider].defaultUrl,
		});
	};

	return (
		<div className="flex flex-col gap-3">
			<div className="flex items-center justify-between gap-2">
				<div className="min-w-0 flex-1">
					<h3 className="text-xs font-semibold">
						{t("agent.settings.web_search_title")}
					</h3>
					<p className="text-muted-foreground text-[10px]">
						{t("agent.settings.web_search_hint")}
					</p>
				</div>
				<Switch
					checked={webSearchEnabled}
					onCheckedChange={(checked) =>
						setWebSearchConfig({ enabled: checked })
					}
					aria-label={t("agent.settings.web_search_toggle")}
					className="shrink-0"
				/>
			</div>

			{webSearchEnabled && (
				<div className="flex flex-col gap-3">
					<div className="flex flex-col gap-1">
						<Label htmlFor="web-search-provider" className="text-xs">
							{t("agent.settings.provider")}
						</Label>
						<Select
							value={webSearchProvider}
							onValueChange={(v) =>
								handleProviderChange(v as WebSearchProvider)
							}
						>
							<SelectTrigger id="web-search-provider" className="h-7 text-xs">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{WEB_SEARCH_PROVIDER_OPTIONS.map((opt) => (
									<SelectItem
										key={opt.value}
										value={opt.value}
										className="text-xs"
									>
										{opt.labelKey ? t(opt.labelKey) : opt.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>

					{webSearchProvider === "auto" ? (
						<p className="text-muted-foreground text-[10px]">
							{t("agent.settings.web_search_auto_hint")}
						</p>
					) : (
						<>
							<div className="flex flex-col gap-1">
								<Label htmlFor="web-search-base-url" className="text-xs">
									{t("agent.settings.base_url")}
								</Label>
								<Input
									id="web-search-base-url"
									key={`web-search-base-url-${webSearchProvider}`}
									defaultValue={webSearchBaseUrl || defaultBaseUrl}
									placeholder={defaultBaseUrl}
									onBlur={(e) =>
										setWebSearchConfig({ baseUrl: e.target.value })
									}
									className="h-7 text-xs"
								/>
							</div>

							<div className="flex flex-col gap-1">
								<Label htmlFor="web-search-api-key" className="text-xs">
									{t("agent.settings.api_key")}
								</Label>
								<div className="relative">
									<Input
										id="web-search-api-key"
										key={`web-search-api-key-${webSearchProvider}`}
										type={showKey ? "text" : "password"}
										defaultValue={webSearchApiKey}
										placeholder={
											selectedOption?.optionalKey
												? t(
														"agent.settings.web_search_optional_key_placeholder",
													)
												: (selectedOption?.keyPlaceholder ?? "sk-...")
										}
										onBlur={(e) =>
											setWebSearchConfig({ apiKey: e.target.value })
										}
										className="h-7 pr-8 text-xs"
									/>
									<Button
										variant="ghost"
										size="icon"
										className="absolute right-0 top-0 h-7 w-8"
										onClick={() => setShowKey((s) => !s)}
										aria-label={
											showKey
												? t("agent.settings.hide_api_key")
												: t("agent.settings.show_api_key")
										}
										title={
											showKey
												? t("agent.settings.hide_api_key")
												: t("agent.settings.show_api_key")
										}
									>
										<HugeiconsIcon
											icon={showKey ? ViewOffIcon : ViewIcon}
											className="size-3.5"
										/>
									</Button>
								</div>
							</div>
						</>
					)}
				</div>
			)}
		</div>
	);
}

export function AgentSettings() {
	const {
		llmProvider,
		llmBaseUrl,
		llmApiKey,
		llmModel,
		llmContextLength,
		setLLMConfig,
		resetLLMConfig,
	} = useAISettingsStore();
	const t = useT("editor.panels");

	const handleResetDefaults = () => {
		resetLLMConfig();
	};

	return (
		<ScrollArea className="flex-1">
			<div className="flex flex-col gap-4 p-3">
				{/* Default Configuration */}
				<div className="flex flex-col gap-3">
					<div className="flex items-center gap-2">
						<h3 className="text-xs font-semibold">
							{t("agent.settings.default_configuration")}
						</h3>
						<span className="text-muted-foreground text-[10px]">
							{t("agent.settings.director_auto")}
						</span>
					</div>
					<LLMConfigFields
						prefix="default"
						provider={llmProvider}
						baseUrl={llmBaseUrl}
						apiKey={llmApiKey}
						model={llmModel}
						contextLength={llmContextLength}
						onProviderChange={(v) => setLLMConfig({ provider: v })}
						onBaseUrlChange={(v) => setLLMConfig({ baseUrl: v })}
						onApiKeyChange={(v) => setLLMConfig({ apiKey: v })}
						onModelChange={(v) => setLLMConfig({ model: v })}
						onContextLengthChange={(v) => setLLMConfig({ contextLength: v })}
					/>
				</div>

				<Separator />

				{/* Web Search Configuration */}
				<WebSearchSettingsSection />

				<Separator />

				{/* Per-Role Overrides */}
				<div className="flex flex-col gap-3">
					<div className="flex flex-col gap-0.5">
						<h3 className="text-xs font-semibold">
							{t("agent.settings.per_role_configuration")}
						</h3>
						<p className="text-muted-foreground text-[10px]">
							{t("agent.settings.per_role_hint")}
						</p>
					</div>
					{OVERRIDABLE_ROLES.map((role) => (
						<RoleOverrideItem key={role} role={role} />
					))}
				</div>

				<Separator />

				<Button
					variant="outline"
					size="sm"
					className="text-xs"
					onClick={handleResetDefaults}
				>
					{t("agent.settings.reset_defaults")}
				</Button>
			</div>
		</ScrollArea>
	);
}
