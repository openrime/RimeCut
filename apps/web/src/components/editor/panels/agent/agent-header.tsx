"use client";

import { useAgentStore } from "@/stores/agent-store";
import { EXPERT_ROLES, type ExpertRole } from "@/lib/ai/roles/expert-roles";
import { Button } from "@/components/ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	Settings01Icon,
	ArrowLeft01Icon,
	Delete02Icon,
	PlayIcon,
	Cancel01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { useT } from "@/lib/i18n";

interface AgentHeaderProps {
	isSettingsOpen: boolean;
	onToggleSettings: () => void;
}

export function AgentHeader({
	isSettingsOpen,
	onToggleSettings,
}: AgentHeaderProps) {
	const t = useT("editor.panels");
	const expertRole = useAgentStore((s) => s.expertRole);
	const setExpertRole = useAgentStore((s) => s.setExpertRole);
	const clearChat = useAgentStore((s) => s.clearChat);
	const recoveryError = useAgentStore((s) => s.recoveryError);
	const status = useAgentStore((s) => s.status);
	const unfinishedRunId = useAgentStore((s) => s.unfinishedRunId);
	const resumeUnfinishedRun = useAgentStore((s) => s.resumeUnfinishedRun);
	const discardUnfinishedRun = useAgentStore((s) => s.discardUnfinishedRun);

	const isBusy = status !== "idle" && status !== "error";

	return (
		<div className="flex items-center gap-1 border-b px-2 py-1.5">
			<Select
				value={expertRole}
				onValueChange={(v) => setExpertRole(v as ExpertRole)}
			>
				<SelectTrigger className="h-7 flex-1 text-xs">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{(
						Object.entries(EXPERT_ROLES) as [
							ExpertRole,
							(typeof EXPERT_ROLES)[ExpertRole],
						][]
					).map(([key]) => (
						<SelectItem key={key} value={key} className="text-xs">
							{t(`agent.roles.${key}.name`)}
						</SelectItem>
					))}
				</SelectContent>
			</Select>

			{isBusy && (
				<div className="size-3 animate-spin rounded-full border-2 border-primary border-t-transparent" />
			)}

			{unfinishedRunId && (
				<>
					<Button
						variant="ghost"
						size="icon"
						className="size-7"
						aria-label={t("agent.continue_run.resume")}
						title={t("agent.continue_run.resume")}
						onClick={() => void resumeUnfinishedRun()}
					>
						<HugeiconsIcon icon={PlayIcon} className="size-3.5" />
					</Button>
					<Button
						variant="ghost"
						size="icon"
						className="size-7"
						aria-label={t("agent.continue_run.discard")}
						title={t("agent.continue_run.discard")}
						onClick={discardUnfinishedRun}
					>
						<HugeiconsIcon icon={Cancel01Icon} className="size-3.5" />
					</Button>
				</>
			)}
			<Button
				variant="ghost"
				size="icon"
				className="size-7"
				aria-label={t("agent.header.clear")}
				title={t("agent.header.clear")}
				disabled={!!recoveryError}
				onClick={clearChat}
			>
				<HugeiconsIcon icon={Delete02Icon} className="size-3.5" />
			</Button>
			<Button
				variant="ghost"
				size="icon"
				className="size-7"
				onClick={onToggleSettings}
				aria-label={t("agent.header.settings")}
				title={t("agent.header.settings")}
			>
				<HugeiconsIcon
					icon={isSettingsOpen ? ArrowLeft01Icon : Settings01Icon}
					className="size-3.5"
				/>
			</Button>
		</div>
	);
}
