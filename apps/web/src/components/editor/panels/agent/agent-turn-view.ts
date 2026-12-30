import { SWITCH_ROLE_TOOL_NAME } from "rimeagent";
import type {
	AgentInterruptedCause,
	AgentTurnOutcome,
	HostAgentMessage,
	HostToolResultSummary,
} from "@/lib/ai/host-message-types";

export type TurnToolStepStatus =
	| "running"
	| "awaiting_approval"
	| "interrupted"
	| "pending"
	| "succeeded"
	| "failed";

export interface TurnToolStep {
	readonly id: string;
	readonly name: string;
	readonly status: TurnToolStepStatus;
	readonly message?: string;
	readonly undoable: boolean;
}

export type TurnRenderItem =
	| {
			readonly kind: "message";
			readonly id: string;
			readonly message: HostAgentMessage;
	  }
	| {
			readonly kind: "role_switch";
			readonly id: string;
			readonly role: string;
	  }
	| {
			readonly kind: "tool_group";
			readonly id: string;
			readonly steps: TurnToolStep[];
	  };

export interface TurnView {
	readonly messages: HostAgentMessage[];
	readonly items: TurnRenderItem[];
	readonly undoMessageId: string | null;
	readonly startMessageId: string;
	readonly editCount: number;
	readonly hasAssistantActivity: boolean;
}

export interface GroupTurnsOptions {
	readonly isRunning?: boolean;
	readonly pendingApprovalToolCallId?: string | null;
	readonly isInterrupted?: boolean;
}

interface TurnExtractionContext {
	readonly isTurnRunning: boolean;
	readonly pendingApprovalToolCallId: string | null;
	readonly isTurnInterrupted: boolean;
}

function resolveUnmatchedStepStatus(
	toolCallId: string,
	context: TurnExtractionContext,
): TurnToolStepStatus {
	if (context.pendingApprovalToolCallId === toolCallId) {
		return "awaiting_approval";
	}
	if (context.isTurnRunning) {
		return "running";
	}
	if (context.pendingApprovalToolCallId) {
		return "pending";
	}
	if (context.isTurnInterrupted) {
		return "interrupted";
	}
	return "pending";
}

function extractMessageToolSteps(
	msg: HostAgentMessage,
	context: TurnExtractionContext,
): TurnToolStep[] {
	const nonRoleCalls = (msg.toolCalls ?? []).filter(
		(tc) => tc.function.name !== SWITCH_ROLE_TOOL_NAME,
	);
	const remainingResults: HostToolResultSummary[] = (
		msg.toolResults ?? []
	).filter((r) => r.name !== SWITCH_ROLE_TOOL_NAME);

	if (nonRoleCalls.length > 0) {
		return nonRoleCalls.map((tc) => {
			let matchIndex = remainingResults.findIndex(
				(r) => r.toolCallId !== undefined && r.toolCallId === tc.id,
			);
			if (matchIndex === -1) {
				// Legacy serialized histories predating `toolCallId` match strictly by
				// identical tool name without stealing ID-bound or differently named results.
				matchIndex = remainingResults.findIndex(
					(r) => r.toolCallId === undefined && r.name === tc.function.name,
				);
			}
			const matched =
				matchIndex >= 0 ? remainingResults.splice(matchIndex, 1)[0] : undefined;
			if (!matched) {
				return {
					id: tc.id,
					name: tc.function.name,
					status: resolveUnmatchedStepStatus(tc.id, context),
					undoable: false,
				};
			}
			return {
				id: tc.id,
				name: tc.function.name,
				status: matched.success ? "succeeded" : "failed",
				message: matched.message,
				undoable: matched.undoable,
			};
		});
	}

	if (remainingResults.length > 0) {
		return remainingResults.map((res, index) => ({
			id: res.toolCallId ?? `${msg.id}:result:${index}`,
			name: res.name,
			status: res.success ? "succeeded" : "failed",
			message: res.message,
			undoable: res.undoable,
		}));
	}

	return [];
}

function buildTurnView(
	msgs: HostAgentMessage[],
	context: TurnExtractionContext,
): TurnView {
	const firstUndoable = msgs.find(
		(m) =>
			m.role === "assistant" &&
			m.commandCheckpoint !== undefined &&
			m.toolResults?.some((r) => r.undoable),
	);

	let editCount = 0;
	let hasAssistantActivity = false;
	const items: TurnRenderItem[] = [];

	for (const msg of msgs) {
		if (msg.role === "user") {
			items.push({ kind: "message", id: msg.id, message: msg });
			continue;
		}
		if (msg.role !== "assistant") continue;

		for (const res of msg.toolResults ?? []) {
			if (res.undoable) editCount++;
		}

		const hasVisibleText = Boolean(msg.content?.trim()) || Boolean(msg.isError);
		if (hasVisibleText && !msg.isError) {
			hasAssistantActivity = true;
		}
		if (hasVisibleText) {
			items.push({ kind: "message", id: msg.id, message: msg });
		}

		const roleSwitchCalls = (msg.toolCalls ?? []).filter(
			(tc) => tc.function.name === SWITCH_ROLE_TOOL_NAME,
		);
		for (const switchCall of roleSwitchCalls) {
			hasAssistantActivity = true;
			let role = "";
			try {
				const parsed = JSON.parse(switchCall.function.arguments) as {
					role?: unknown;
				};
				role = typeof parsed.role === "string" ? parsed.role : "";
			} catch {
				role = "";
			}
			items.push({
				kind: "role_switch",
				id: `${msg.id}:role:${switchCall.id}`,
				role,
			});
		}

		const toolSteps = extractMessageToolSteps(msg, context);
		if (toolSteps.length > 0) {
			hasAssistantActivity = true;
			const previous = items[items.length - 1];
			if (previous?.kind === "tool_group") {
				previous.steps.push(...toolSteps);
			} else {
				items.push({
					kind: "tool_group",
					id: `${msg.id}:tools`,
					steps: [...toolSteps],
				});
			}
		}
	}

	return {
		messages: msgs,
		items,
		undoMessageId: firstUndoable?.id ?? null,
		startMessageId: msgs[0].id,
		editCount,
		hasAssistantActivity,
	};
}

export function groupTurnsForView(
	messages: readonly HostAgentMessage[],
	optionsOrRunning: boolean | GroupTurnsOptions = false,
): TurnView[] {
	const normalized: GroupTurnsOptions =
		typeof optionsOrRunning === "boolean"
			? { isRunning: optionsOrRunning }
			: optionsOrRunning;
	const rawTurns: HostAgentMessage[][] = [];
	let current: HostAgentMessage[] = [];

	for (const msg of messages) {
		if (msg.role === "tool") continue;
		if (msg.role === "user" && current.length > 0) {
			rawTurns.push(current);
			current = [];
		}
		current.push(msg);
	}
	if (current.length > 0) rawTurns.push(current);

	return rawTurns.map((msgs, index) => {
		const isLastTurn = index === rawTurns.length - 1;
		return buildTurnView(msgs, {
			isTurnRunning: Boolean(normalized.isRunning) && isLastTurn,
			pendingApprovalToolCallId: isLastTurn
				? (normalized.pendingApprovalToolCallId ?? null)
				: null,
			isTurnInterrupted: Boolean(normalized.isInterrupted) && isLastTurn,
		});
	});
}

export function resolveTurnOutcome(options: {
	turn: TurnView;
	isLastTurn: boolean;
	recordedOutcome?: AgentTurnOutcome;
	unfinishedRunId: string | null;
	interruptedCause: AgentInterruptedCause | null;
}): AgentTurnOutcome {
	const {
		turn,
		isLastTurn,
		recordedOutcome,
		unfinishedRunId,
		interruptedCause,
	} = options;

	if (isLastTurn && unfinishedRunId) {
		const cause =
			interruptedCause ??
			(recordedOutcome?.kind === "interrupted"
				? recordedOutcome.cause
				: "interrupted");
		return { kind: "interrupted", cause };
	}

	if (recordedOutcome) {
		return recordedOutcome;
	}

	const lastAssistant = [...turn.messages]
		.reverse()
		.find((m) => m.role === "assistant");
	if (
		lastAssistant &&
		(lastAssistant.isError || lastAssistant.content.startsWith("Error: "))
	) {
		return { kind: "failed", message: lastAssistant.content };
	}

	if (!turn.hasAssistantActivity) {
		return { kind: "interrupted", cause: "interrupted" };
	}

	return { kind: "completed" };
}

export function extractThinkingPreview(thinking: string): string {
	const lines = thinking
		.split(/\r?\n/)
		.map((line) =>
			line
				.replace(/^#{1,6}\s+/, "")
				.replace(/[*_`~]/g, "")
				.trim(),
		)
		.filter((line) => line.length > 0);
	if (lines.length === 0) return "";
	return lines[lines.length - 1] ?? "";
}
