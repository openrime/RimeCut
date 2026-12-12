"use client";

import { useEffect, useRef, useMemo, useCallback } from "react";
import { useAgentStore } from "@/stores/agent-store";
import { AgentMessageBubble } from "./agent-message";
import { AgentApprovalCard } from "./agent-approval-card";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { Undo2, ArrowRightLeft } from "lucide-react";
import type { AgentMessage } from "rimeagent";
import { EXPERT_ROLES } from "@/lib/ai/roles/expert-roles";

import { useT } from "@/lib/i18n";

interface Turn {
	messages: AgentMessage[];
	undoMessageId: string | null;
	startMessageId: string;
}

function groupTurns(messages: AgentMessage[]): Turn[] {
	const turns: Turn[] = [];
	let current: AgentMessage[] = [];

	for (const msg of messages) {
		if (msg.role === "tool") continue;
		if (msg.role === "user" && current.length > 0) {
			turns.push(buildTurn(current));
			current = [];
		}
		current.push(msg);
	}
	if (current.length > 0) turns.push(buildTurn(current));
	return turns;
}

function buildTurn(msgs: AgentMessage[]): Turn {
	const first = msgs.find(
		(m) =>
			m.role === "assistant" &&
			m.commandCheckpoint !== undefined &&
			m.toolResults?.some((r) => r.undoable),
	);
	return {
		messages: msgs,
		undoMessageId: first?.id ?? null,
		startMessageId: msgs[0].id,
	};
}

function TurnDivider({
	undoMessageId,
	onUndo,
	t,
}: {
	undoMessageId: string | null;
	onUndo: () => void;
	t: (key: string, values?: Record<string, unknown>) => string;
}) {
	return (
		<div className="flex items-center gap-2 py-1">
			<div className="flex-1 border-t border-white/50" />
			{undoMessageId && (
				<Tooltip>
					<TooltipTrigger asChild>
						<button
							type="button"
							onClick={onUndo}
							className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-white/50 hover:text-white/80"
						>
							<Undo2 className="h-3 w-3" />
							{t("agent.chat.undo")}
						</button>
					</TooltipTrigger>
					<TooltipContent side="top">
						<p className="text-xs">{t("agent.chat.undo_turn")}</p>
					</TooltipContent>
				</Tooltip>
			)}
		</div>
	);
}

export function AgentChat() {
	const messages = useAgentStore((s) => s.messages);
	const status = useAgentStore((s) => s.status);
	const streamingContent = useAgentStore((s) => s.streamingContent);
	const undoTurn = useAgentStore((s) => s.undoTurn);
	const bottomRef = useRef<HTMLDivElement>(null);
	const turnRefs = useRef<Map<number, HTMLDivElement>>(new Map());
	const t = useT("editor.panels");
	const recoverRunState = useAgentStore((s) => s.recoverRunState);

	// Refresh recovery: rehydrate durable unfinished-run state (interrupted
	// run → continue button; awaiting approval → approve/deny card).
	useEffect(() => {
		void recoverRunState();
	}, [recoverRunState]);
	const scrollRaf = useRef<number | null>(null);
	useEffect(() => {
		void messages.length;
		void streamingContent;
		if (scrollRaf.current !== null) return;
		scrollRaf.current = requestAnimationFrame(() => {
			bottomRef.current?.scrollIntoView({ behavior: "smooth" });
			scrollRaf.current = null;
		});
		return () => {
			if (scrollRaf.current !== null) {
				cancelAnimationFrame(scrollRaf.current);
				scrollRaf.current = null;
			}
		};
	}, [messages.length, streamingContent]);

	const isStreaming = status === "streaming" || status === "thinking";
	const turns = useMemo(() => groupTurns(messages), [messages]);

	const handleUndo = useCallback(
		(turnIndex: number, undoMessageId: string, startMessageId: string) => {
			undoTurn(undoMessageId, startMessageId);
			const prevEl = turnRefs.current.get(turnIndex - 1);
			if (prevEl) {
				requestAnimationFrame(() =>
					prevEl.scrollIntoView({ behavior: "smooth", block: "end" }),
				);
			}
		},
		[undoTurn],
	);

	return (
		<TooltipProvider delayDuration={300}>
			<ScrollArea className="flex-1 min-h-0">
				<div className="flex flex-col gap-3 p-3">
					{messages.length === 0 && !isStreaming && (
						<p className="text-muted-foreground text-center text-xs mt-8">
							{t("agent.empty_state")}
						</p>
					)}
					{turns.map((turn, ti) => {
						const isLastTurn = ti === turns.length - 1;
						const turnComplete = !isLastTurn || !isStreaming;
						return (
							<div
								key={turn.startMessageId}
								ref={(el) => {
									if (el) turnRefs.current.set(ti, el);
									else turnRefs.current.delete(ti);
								}}
								className="flex flex-col gap-3"
							>
								{turn.messages.map((msg) => {
									const switchTC =
										msg.role === "assistant" &&
										msg.toolCalls?.find(
											(tc) => tc.function.name === "switch_expert_role",
										);
									if (switchTC) {
										let roleName = "";
										try {
											const a = JSON.parse(switchTC.function.arguments);
											roleName = EXPERT_ROLES[
												a.role as keyof typeof EXPERT_ROLES
											]
												? t(`agent.roles.${a.role}.name`)
												: String(a.role ?? "");
										} catch {}
										return (
											<div key={msg.id} className="flex flex-col gap-1">
												{msg.content?.trim() && (
													<AgentMessageBubble message={msg} />
												)}
												<div className="flex justify-start">
													<div className="flex items-center gap-1 rounded px-2 py-0.5 text-[10px] text-purple-400">
														<ArrowRightLeft className="h-3 w-3" />→ {roleName}
													</div>
												</div>
											</div>
										);
									}
									if (
										msg.role === "assistant" &&
										msg.toolCalls?.length &&
										!msg.content?.trim()
									) {
										return null;
									}
									return <AgentMessageBubble key={msg.id} message={msg} />;
								})}
								{turnComplete && (
									<TurnDivider
										t={t}
										undoMessageId={turn.undoMessageId}
										onUndo={() => {
											if (turn.undoMessageId) {
												handleUndo(ti, turn.undoMessageId, turn.startMessageId);
											}
										}}
									/>
								)}
							</div>
						);
					})}
					{isStreaming && streamingContent && (
						<AgentMessageBubble
							message={{
								id: "__streaming",
								role: "assistant",
								content: streamingContent,
								createdAt: Date.now(),
							}}
							isStreaming
						/>
					)}
					{status === "thinking" && !streamingContent && (
						<div className="flex justify-start">
							<div className="bg-muted rounded-lg px-3 py-2 text-sm text-muted-foreground">
								{t("agent.chat.thinking")}
								<span className="animate-pulse">...</span>
							</div>
						</div>
					)}
					<AgentApprovalCard />
					<div ref={bottomRef} />
				</div>
			</ScrollArea>
		</TooltipProvider>
	);
}
