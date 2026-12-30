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
import { AlertTriangle, Loader2 } from "lucide-react";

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
	const activeProgress = useAgentStore((s) => s.activeProgress);
	const unfinishedRunId = useAgentStore((s) => s.unfinishedRunId);
	const pendingApproval = useAgentStore((s) => s.pendingApproval);
	const resumeUnfinishedRun = useAgentStore((s) => s.resumeUnfinishedRun);
	const discardUnfinishedRun = useAgentStore((s) => s.discardUnfinishedRun);

	const isBusy = status !== "idle" && status !== "error";

	const statusBadgeLabel = isBusy
		? activeProgress?.phase === "executing_tools" &&
			activeProgress.activeTools[0]
			? t("agent.status.executing_tool", {
					tool: activeProgress.activeTools[0],
				})
			: status === "streaming"
				? t("agent.status.streaming")
				: t("agent.status.thinking")
		: null;

	return (
		<div className="flex items-center gap-1 border-b px-2 py-1.5">
			<Select
				value={expertRole}
				onValueChange={(v) => setExpertRole(v as ExpertRole)}
			>
				<SelectTrigger className="h-7 flex-1 min-w-0 text-xs">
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

			{isBusy && statusBadgeLabel && (
				<div
					title={statusBadgeLabel}
					className="flex max-w-32 shrink-0 items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary"
				>
					<Loader2 className="size-3 shrink-0 animate-spin" />
					<span className="truncate">{statusBadgeLabel}</span>
				</div>
			)}

			{!isBusy && pendingApproval && (
				<div
					title={t("agent.approval.pending")}
					className="flex shrink-0 items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
				>
					<AlertTriangle className="size-3 shrink-0" />
					<span className="truncate">{t("agent.approval.pending")}</span>
				</div>
			)}

			{!isBusy && !pendingApproval && unfinishedRunId && isSettingsOpen && (
				<>
					<Button
						variant="ghost"
						size="icon"
						className="size-7 text-amber-600 dark:text-amber-400"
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
				disabled={Boolean(recoveryError)}
				onClick={() => clearChat()}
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
