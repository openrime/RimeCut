"use client";

import { useRef } from "react";
import { useAgentStore } from "@/stores/agent-store";
import { useAISettingsStore } from "@/stores/ai-settings-store";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { SentIcon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";

import { useT } from "@/lib/i18n";

export function AgentInput() {
	const t = useT("editor.panels");
	const recoveryError = useAgentStore((s) => s.recoveryError);
	const recoverRunState = useAgentStore((s) => s.recoverRunState);
	const status = useAgentStore((s) => s.status);
	const pendingApproval = useAgentStore((s) => s.pendingApproval);
	const sendMessage = useAgentStore((s) => s.sendMessage);
	const cancel = useAgentStore((s) => s.cancel);
	const expertRole = useAgentStore((s) => s.expertRole);
	const apiKey = useAISettingsStore(
		(s) => s.getConfigForRole(expertRole).apiKey,
	);
	const textareaRef = useRef<HTMLTextAreaElement>(null);

	const noKey = !apiKey.trim();
	const isBusy = (status !== "idle" && status !== "error") || !!pendingApproval;
	const handleSend = () => {
		const value = textareaRef.current?.value.trim();
		if (!value || isBusy) return;
		sendMessage(value);
		if (textareaRef.current) textareaRef.current.value = "";
	};

	const handleKeyDown = (e: React.KeyboardEvent) => {
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault();
			handleSend();
		}
	};

	return (
		<div className="border-t p-2 flex flex-col gap-1.5" data-keybinding-free>
			{recoveryError && (
				<div role="alert" className="text-xs text-destructive">
					<p>{t("agent.recovery.error", { message: recoveryError })}</p>
					<Button size="sm" onClick={() => void recoverRunState()}>
						{t("agent.recovery.retry")}
					</Button>
				</div>
			)}
			{noKey && (
				<p className="text-muted-foreground text-xs px-1">
					{t("agent.input.api_key_hint")}
				</p>
			)}
			<div className="flex items-end gap-1.5">
				<Textarea
					ref={textareaRef}
					placeholder={
						noKey
							? t("agent.input.api_key_required")
							: t("agent.input.placeholder")
					}
					aria-label={
						noKey
							? t("agent.input.api_key_required")
							: t("agent.input.placeholder")
					}
					disabled={isBusy || noKey || !!recoveryError}
					onKeyDown={handleKeyDown}
					className="min-h-[2.5rem] max-h-[7.5rem] resize-none text-sm flex-1"
					rows={3}
				/>
				{isBusy ? (
					<Button
						variant="ghost"
						size="icon"
						onClick={cancel}
						className="shrink-0"
						aria-label={t("agent.input.cancel")}
						title={t("agent.input.cancel")}
					>
						<HugeiconsIcon icon={Cancel01Icon} className="size-4" />
					</Button>
				) : (
					<Button
						variant="ghost"
						size="icon"
						onClick={handleSend}
						aria-label={t("agent.input.send")}
						title={t("agent.input.send")}
						disabled={noKey || !!recoveryError}
						className="shrink-0"
					>
						<HugeiconsIcon icon={SentIcon} className="size-4" />
					</Button>
				)}
			</div>
		</div>
	);
}
