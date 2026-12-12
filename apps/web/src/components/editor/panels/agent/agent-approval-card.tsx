"use client";

import { useMemo } from "react";
import { ShieldAlert, Check, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAgentStore, findPendingToolCall } from "@/stores/agent-store";
import { useT } from "@/lib/i18n";

/**
 * Pending approval card. run_awaiting_approval events carry only the call ID;
 * the tool name and arguments are recovered from the persisted assistant
 * message's toolCalls so the user can review exactly what will run.
 */
export function AgentApprovalCard() {
	const pendingApproval = useAgentStore((s) => s.pendingApproval);
	const messages = useAgentStore((s) => s.messages);
	const decideApproval = useAgentStore((s) => s.decideApproval);
	const t = useT("editor.panels");

	const toolCall = useMemo(
		() =>
			pendingApproval
				? findPendingToolCall(messages, pendingApproval.toolCallId)
				: undefined,
		[messages, pendingApproval],
	);

	if (!pendingApproval) return null;

	let argsPreview = "";
	if (toolCall) {
		try {
			argsPreview = JSON.stringify(
				JSON.parse(toolCall.function.arguments),
				null,
				2,
			);
		} catch {
			argsPreview = toolCall.function.arguments;
		}
	}

	return (
		<div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 flex flex-col gap-2">
			<div className="flex items-center gap-2 text-xs font-medium text-amber-600 dark:text-amber-400">
				<ShieldAlert className="h-4 w-4" />
				{t("agent.approval.pending")}
			</div>
			{toolCall ? (
				<div className="text-xs flex flex-col gap-1">
					<div>
						<span className="text-muted-foreground">
							{t("agent.approval.tool")}:{" "}
						</span>
						<code className="font-mono">{toolCall.function.name}</code>
					</div>
					{argsPreview && (
						<pre className="max-h-32 overflow-auto rounded bg-muted p-2 text-[10px] leading-relaxed whitespace-pre-wrap break-all">
							{argsPreview}
						</pre>
					)}
				</div>
			) : (
				<div className="text-xs text-muted-foreground">
					{t("agent.approval.waiting")}
				</div>
			)}
			<div className="flex gap-2 justify-end">
				<Button
					size="sm"
					variant="outline"
					onClick={() => void decideApproval("deny")}
				>
					<X className="h-3.5 w-3.5" />
					{t("agent.approval.deny")}
				</Button>
				<Button size="sm" onClick={() => void decideApproval("allow")}>
					<Check className="h-3.5 w-3.5" />
					{t("agent.approval.approve")}
				</Button>
			</div>
		</div>
	);
}
