"use client";

import { useEffect, useRef, useMemo, useCallback, useState } from "react";
import { useAgentStore } from "@/stores/agent-store";
import { AgentMessageBubble } from "./agent-message";
import { AgentApprovalCard } from "./agent-approval-card";
import {
	groupTurnsForView,
	resolveTurnOutcome,
	type TurnToolStep,
} from "./agent-turn-view";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	AlertTriangle,
	ArrowRightLeft,
	Check,
	CheckCircle2,
	ChevronRight,
	Clock,
	Loader2,
	OctagonPause,
	PauseCircle,
	Play,
	RotateCcw,
	ShieldAlert,
	Undo2,
	Wrench,
	X,
	XCircle,
} from "lucide-react";
import type {
	AgentActiveProgress,
	AgentInterruptedCause,
	AgentTurnOutcome,
} from "@/lib/ai/host-message-types";
import { EXPERT_ROLES } from "@/lib/ai/roles/expert-roles";
import { cn } from "@/utils/ui";

import { useT } from "@/lib/i18n";

type TranslateFn = (key: string, values?: Record<string, unknown>) => string;

function ToolActivityGroup({
	steps,
	t,
}: {
	steps: readonly TurnToolStep[];
	t: TranslateFn;
}) {
	const [expanded, setExpanded] = useState(false);
	const runningStep = steps.find((step) => step.status === "running");
	const awaitingApprovalStep = steps.find(
		(step) => step.status === "awaiting_approval",
	);
	const executedCount = steps.filter(
		(step) => step.status === "succeeded" || step.status === "failed",
	).length;
	const unexecutedCount = steps.length - executedCount;
	const editCount = steps.filter(
		(step) => step.status === "succeeded" && step.undoable,
	).length;
	const failedCount = steps.filter((step) => step.status === "failed").length;

	const summaryLabel = runningStep
		? t("agent.chat.running_tool", { tool: runningStep.name })
		: awaitingApprovalStep && executedCount === 0
			? t("agent.chat.awaiting_approval_tool", {
					tool: awaitingApprovalStep.name,
				})
			: executedCount > 0
				? t("agent.chat.steps_executed", { count: executedCount })
				: t("agent.chat.steps_not_executed", { count: unexecutedCount });

	return (
		<div className="flex flex-col gap-1">
			<div className="flex justify-start">
				<button
					type="button"
					aria-expanded={expanded}
					aria-label={
						expanded ? t("agent.chat.hide_steps") : t("agent.chat.show_steps")
					}
					onClick={() => setExpanded((v) => !v)}
					className="flex max-w-[92%] items-center gap-1.5 rounded-md border border-border/60 bg-muted/50 px-2 py-1 text-left text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
				>
					{runningStep ? (
						<Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary" />
					) : awaitingApprovalStep && executedCount === 0 ? (
						<ShieldAlert className="h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" />
					) : (
						<ChevronRight
							className={cn(
								"h-3 w-3 shrink-0 transition-transform",
								expanded && "rotate-90",
							)}
						/>
					)}
					<Wrench className="h-3 w-3 shrink-0 opacity-70" />
					<span className="truncate">{summaryLabel}</span>
					{!runningStep && editCount > 0 && (
						<span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.2 text-[10px] font-medium text-primary">
							{t("agent.chat.edits_count", { count: editCount })}
						</span>
					)}
					{!runningStep && awaitingApprovalStep && executedCount > 0 && (
						<span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.2 text-[10px] font-medium text-amber-600 dark:text-amber-400">
							{t("agent.approval.pending")}
						</span>
					)}
					{!runningStep &&
						!awaitingApprovalStep &&
						executedCount > 0 &&
						unexecutedCount > 0 && (
							<span className="shrink-0 rounded bg-muted px-1.5 py-0.2 text-[10px] font-medium text-muted-foreground">
								{t("agent.chat.steps_unexecuted_badge", {
									count: unexecutedCount,
								})}
							</span>
						)}
					{!runningStep && failedCount > 0 && (
						<AlertTriangle className="h-3 w-3 shrink-0 text-amber-500" />
					)}
				</button>
			</div>
			{expanded && (
				<div className="ml-2 flex flex-col gap-1 border-l-2 border-border/70 pl-2.5 py-0.5">
					{steps.map((step) => (
						<div
							key={step.id}
							className="flex items-start gap-1.5 text-[11px] text-muted-foreground"
						>
							{step.status === "running" ? (
								<Loader2 className="mt-0.5 h-3 w-3 shrink-0 animate-spin text-primary" />
							) : step.status === "awaiting_approval" ? (
								<ShieldAlert className="mt-0.5 h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" />
							) : step.status === "succeeded" ? (
								<Check className="mt-0.5 h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
							) : step.status === "failed" ? (
								<X className="mt-0.5 h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" />
							) : (
								<Clock className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground" />
							)}
							<div className="min-w-0 flex-1">
								<code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-foreground">
									{step.name}
								</code>
								{step.message ? (
									<span className="ml-1.5 break-words text-[10px] text-muted-foreground">
										{step.message}
									</span>
								) : step.status === "awaiting_approval" ? (
									<span className="ml-1.5 text-[10px] text-amber-600 dark:text-amber-400">
										{t("agent.approval.pending")}
									</span>
								) : step.status === "interrupted" ||
									step.status === "pending" ? (
									<span className="ml-1.5 text-[10px] text-muted-foreground">
										{t("agent.chat.step_not_executed")}
									</span>
								) : null}
							</div>
						</div>
					))}
				</div>
			)}
		</div>
	);
}

function TurnFooter({
	outcome,
	editCount,
	undoMessageId,
	onUndo,
	t,
}: {
	outcome: AgentTurnOutcome;
	editCount: number;
	undoMessageId: string | null;
	onUndo: () => void;
	t: TranslateFn;
}) {
	let icon = <CheckCircle2 className="h-3 w-3 shrink-0" />;
	let label =
		editCount > 0
			? t("agent.turn.completed_with_edits", { count: editCount })
			: t("agent.turn.completed");
	let toneClass = "text-emerald-600 dark:text-emerald-400";

	if (outcome.kind === "max_iterations") {
		icon = <PauseCircle className="h-3 w-3 shrink-0" />;
		label = t("agent.turn.paused_max_steps");
		toneClass = "text-amber-600 dark:text-amber-400";
	} else if (outcome.kind === "interrupted") {
		if (outcome.cause === "cancelled") {
			icon = <OctagonPause className="h-3 w-3 shrink-0" />;
			label = t("agent.turn.cancelled");
			toneClass = "text-muted-foreground";
		} else {
			icon = <AlertTriangle className="h-3 w-3 shrink-0" />;
			label = t("agent.turn.interrupted");
			toneClass = "text-amber-600 dark:text-amber-400";
		}
	} else if (outcome.kind === "failed") {
		icon = <XCircle className="h-3 w-3 shrink-0" />;
		label = t("agent.turn.failed");
		toneClass = "text-destructive";
	}

	return (
		<div className="flex items-center gap-2 py-1">
			<div
				className={cn(
					"flex shrink-0 items-center gap-1 text-[11px] font-medium",
					toneClass,
				)}
			>
				{icon}
				<span>{label}</span>
			</div>
			<div className="flex-1 border-t border-border" />
			{undoMessageId && (
				<Tooltip>
					<TooltipTrigger asChild>
						<button
							type="button"
							onClick={onUndo}
							className="flex shrink-0 items-center gap-1 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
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

function LiveRunStatus({
	activeProgress,
	hasStreamingContent,
	t,
}: {
	activeProgress: AgentActiveProgress | null;
	hasStreamingContent: boolean;
	t: TranslateFn;
}) {
	const phase = activeProgress?.phase ?? "thinking";
	const step = activeProgress?.iteration ?? 1;
	const activeTools = activeProgress?.activeTools ?? [];

	if (hasStreamingContent && phase === "streaming") {
		return null;
	}

	let label: string;
	if (phase === "executing_tools" && activeTools.length > 0) {
		const primary = activeTools[0] ?? "";
		label =
			activeTools.length > 1
				? t("agent.status.executing_tools_many", {
						tool: primary,
						more: activeTools.length - 1,
					})
				: t("agent.status.executing_tool", { tool: primary });
	} else if (step > 1) {
		label = t("agent.status.thinking_step", { step });
	} else {
		label = t("agent.status.thinking");
	}

	return (
		<div className="flex justify-start" aria-live="polite">
			<div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/70 px-3 py-2 text-xs text-muted-foreground">
				<Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
				<span>{label}</span>
				{step > 1 && phase === "executing_tools" && (
					<span className="rounded bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
						{t("agent.status.step_badge", { step })}
					</span>
				)}
			</div>
		</div>
	);
}

function interruptedTitleKey(cause: AgentInterruptedCause | null): string {
	switch (cause) {
		case "cancelled":
			return "agent.continue_run.title_cancelled";
		case "provider":
			return "agent.continue_run.title_provider";
		case "context_overflow":
			return "agent.continue_run.title_context_overflow";
		case "tool_failure":
			return "agent.continue_run.title_tool_failure";
		default:
			return "agent.continue_run.title_interrupted";
	}
}

function AgentInterruptedCard({
	cause,
	onResume,
	onDiscard,
	t,
}: {
	cause: AgentInterruptedCause | null;
	onResume: () => void;
	onDiscard: () => void;
	t: TranslateFn;
}) {
	const isCancelled = cause === "cancelled";
	return (
		<div
			role="status"
			className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3"
		>
			<div className="flex items-center gap-2 text-xs font-medium text-amber-600 dark:text-amber-400">
				{isCancelled ? (
					<OctagonPause className="h-4 w-4 shrink-0" />
				) : (
					<AlertTriangle className="h-4 w-4 shrink-0" />
				)}
				<span>{t(interruptedTitleKey(cause))}</span>
			</div>
			<p className="text-xs leading-relaxed text-muted-foreground">
				{t(
					isCancelled
						? "agent.continue_run.hint_cancelled"
						: "agent.continue_run.hint",
				)}
			</p>
			<div className="flex flex-wrap justify-end gap-2">
				<Button size="sm" variant="outline" onClick={onDiscard}>
					<RotateCcw className="h-3.5 w-3.5" />
					{t("agent.continue_run.discard")}
				</Button>
				<Button size="sm" onClick={onResume}>
					<Play className="h-3.5 w-3.5" />
					{t("agent.continue_run.resume")}
				</Button>
			</div>
		</div>
	);
}

function AgentStepLimitCard({
	onContinue,
	t,
}: {
	onContinue: () => void;
	t: TranslateFn;
}) {
	return (
		<div
			role="status"
			className="flex flex-col gap-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3"
		>
			<div className="flex items-center gap-2 text-xs font-medium text-amber-600 dark:text-amber-400">
				<PauseCircle className="h-4 w-4 shrink-0" />
				<span>{t("agent.max_iterations.title")}</span>
			</div>
			<p className="text-xs leading-relaxed text-muted-foreground">
				{t("agent.max_iterations.hint")}
			</p>
			<div className="flex justify-end">
				<Button size="sm" onClick={onContinue}>
					<Play className="h-3.5 w-3.5" />
					{t("agent.max_iterations.continue")}
				</Button>
			</div>
		</div>
	);
}

export function AgentChat() {
	const messages = useAgentStore((s) => s.messages);
	const status = useAgentStore((s) => s.status);
	const streamingContent = useAgentStore((s) => s.streamingContent);
	const activeProgress = useAgentStore((s) => s.activeProgress);
	const turnOutcomes = useAgentStore((s) => s.turnOutcomes);
	const unfinishedRunId = useAgentStore((s) => s.unfinishedRunId);
	const interruptedCause = useAgentStore((s) => s.interruptedCause);
	const pendingApproval = useAgentStore((s) => s.pendingApproval);
	const undoTurn = useAgentStore((s) => s.undoTurn);
	const sendMessage = useAgentStore((s) => s.sendMessage);
	const resumeUnfinishedRun = useAgentStore((s) => s.resumeUnfinishedRun);
	const discardUnfinishedRun = useAgentStore((s) => s.discardUnfinishedRun);
	const bottomRef = useRef<HTMLDivElement>(null);
	const turnRefs = useRef<Map<number, HTMLDivElement>>(new Map());
	const t = useT("editor.panels");
	const recoverRunState = useAgentStore((s) => s.recoverRunState);

	// Refresh recovery: rehydrate durable unfinished-run state (interrupted
	// run → continue card; awaiting approval → approve/deny card).
	useEffect(() => {
		void recoverRunState();
	}, [recoverRunState]);

	const scrollRaf = useRef<number | null>(null);
	useEffect(() => {
		void messages.length;
		void streamingContent;
		void unfinishedRunId;
		void pendingApproval;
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
	}, [messages.length, streamingContent, unfinishedRunId, pendingApproval]);

	const isRunning = status === "streaming" || status === "thinking";
	const turns = useMemo(
		() =>
			groupTurnsForView(messages, {
				isRunning,
				pendingApprovalToolCallId: pendingApproval?.toolCallId ?? null,
				isInterrupted: Boolean(unfinishedRunId),
			}),
		[messages, isRunning, pendingApproval?.toolCallId, unfinishedRunId],
	);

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

	const lastTurn = turns[turns.length - 1];
	const lastTurnOutcome = lastTurn
		? resolveTurnOutcome({
				turn: lastTurn,
				isLastTurn: true,
				recordedOutcome: turnOutcomes[lastTurn.startMessageId],
				unfinishedRunId,
				interruptedCause,
			})
		: null;

	const showInterruptedCard =
		!isRunning && !pendingApproval && Boolean(unfinishedRunId);
	const showStepLimitCard =
		!isRunning &&
		!pendingApproval &&
		!unfinishedRunId &&
		lastTurnOutcome?.kind === "max_iterations";

	return (
		<TooltipProvider delayDuration={300}>
			<ScrollArea className="flex-1 min-h-0">
				<div className="flex flex-col gap-3 p-3">
					{messages.length === 0 && !isRunning && !unfinishedRunId && (
						<p className="text-muted-foreground text-center text-xs mt-8">
							{t("agent.empty_state")}
						</p>
					)}
					{turns.map((turn, ti) => {
						const isLastTurn = ti === turns.length - 1;
						const isTurnActive =
							isLastTurn && (isRunning || Boolean(pendingApproval));
						const outcome = resolveTurnOutcome({
							turn,
							isLastTurn,
							recordedOutcome: turnOutcomes[turn.startMessageId],
							unfinishedRunId,
							interruptedCause,
						});
						return (
							<div
								key={turn.startMessageId}
								ref={(el) => {
									if (el) turnRefs.current.set(ti, el);
									else turnRefs.current.delete(ti);
								}}
								className="flex flex-col gap-2.5"
							>
								{turn.items.map((item) => {
									if (item.kind === "role_switch") {
										const roleName =
											item.role &&
											EXPERT_ROLES[item.role as keyof typeof EXPERT_ROLES]
												? t(`agent.roles.${item.role}.name`)
												: item.role;
										return (
											<div key={item.id} className="flex justify-start">
												<div className="flex items-center gap-1 rounded-md bg-purple-500/10 px-2 py-0.5 text-[10px] font-medium text-purple-600 dark:text-purple-400">
													<ArrowRightLeft className="h-3 w-3" />→ {roleName}
												</div>
											</div>
										);
									}
									if (item.kind === "tool_group") {
										return (
											<ToolActivityGroup
												key={item.id}
												steps={item.steps}
												t={t}
											/>
										);
									}
									return (
										<AgentMessageBubble key={item.id} message={item.message} />
									);
								})}
								{!isTurnActive && (
									<TurnFooter
										t={t}
										outcome={outcome}
										editCount={turn.editCount}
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
					{isRunning && streamingContent && (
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
					{isRunning && (
						<LiveRunStatus
							activeProgress={activeProgress}
							hasStreamingContent={Boolean(streamingContent)}
							t={t}
						/>
					)}
					<AgentApprovalCard />
					{showInterruptedCard && (
						<AgentInterruptedCard
							cause={interruptedCause}
							onResume={() => void resumeUnfinishedRun()}
							onDiscard={discardUnfinishedRun}
							t={t}
						/>
					)}
					{showStepLimitCard && (
						<AgentStepLimitCard
							onContinue={() =>
								void sendMessage(t("agent.max_iterations.continue_prompt"))
							}
							t={t}
						/>
					)}
					<div ref={bottomRef} />
				</div>
			</ScrollArea>
		</TooltipProvider>
	);
}
