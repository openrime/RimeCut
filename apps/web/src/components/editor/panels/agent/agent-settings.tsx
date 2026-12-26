"use client";

import { useState } from "react";
import {
	useAISettingsStore,
	type RoleLLMOverride,
} from "@/stores/ai-settings-store";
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

function LLMConfigFields({
	prefix,
	provider,
	baseUrl,
	apiKey,
	model,
	onProviderChange,
	onBaseUrlChange,
	onApiKeyChange,
	onModelChange,
}: {
	prefix: string;
	provider: LLMProvider;
	baseUrl: string;
	apiKey: string;
	model: string;
	onProviderChange: (v: LLMProvider) => void;
	onBaseUrlChange: (v: string) => void;
	onApiKeyChange: (v: string) => void;
	onModelChange: (v: string) => void;
}) {
	const t = useT("editor.panels");
	const [showKey, setShowKey] = useState(false);

	const handleProviderChange = (v: LLMProvider) => {
		onProviderChange(v);
		const opt = PROVIDER_OPTIONS.find((o) => o.value === v);
		if (opt) {
			onBaseUrlChange(opt.defaultUrl);
			onModelChange(opt.defaultModel);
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
						onProviderChange={(v) =>
							setRoleOverrideConfig(role, { provider: v })
						}
						onBaseUrlChange={(v) => setRoleOverrideConfig(role, { baseUrl: v })}
						onApiKeyChange={(v) => setRoleOverrideConfig(role, { apiKey: v })}
						onModelChange={(v) => setRoleOverrideConfig(role, { model: v })}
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

export function AgentSettings() {
	const {
		llmProvider,
		llmBaseUrl,
		llmApiKey,
		llmModel,
		setLLMConfig,
		resetLLMConfig,
	} = useAISettingsStore();
	const t = useT("editor.panels");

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
						onProviderChange={(v) => setLLMConfig({ provider: v })}
						onBaseUrlChange={(v) => setLLMConfig({ baseUrl: v })}
						onApiKeyChange={(v) => setLLMConfig({ apiKey: v })}
						onModelChange={(v) => setLLMConfig({ model: v })}
					/>
				</div>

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
					onClick={resetLLMConfig}
				>
					{t("agent.settings.reset_defaults")}
				</Button>
			</div>
		</ScrollArea>
	);
}
