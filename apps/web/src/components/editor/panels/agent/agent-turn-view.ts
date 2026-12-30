import { SWITCH_ROLE_TOOL_NAME } from "rimeagent";
import type {
	AgentInterruptedCause,
	AgentTurnOutcome,
	HostAgentMessage,
	HostToolResultSummary,
} from "@/lib/ai/host-message-types";

export interface TurnToolStep {
	readonly id: string;
	readonly name: string;
	readonly status: "running" | "succeeded" | "failed";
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

function extractMessageToolSteps(
	msg: HostAgentMessage,
	isTurnRunning: boolean,
): TurnToolStep[] {
	const nonRoleCalls = (msg.toolCalls ?? []).filter(
		(tc) => tc.function.name !== SWITCH_ROLE_TOOL_NAME,
	);
	const remainingResults: HostToolResultSummary[] = [
		...(msg.toolResults ?? []),
	];

	if (nonRoleCalls.length > 0) {
		return nonRoleCalls.map((tc) => {
			const matchIndex = remainingResults.findIndex(
				(r) => r.name === tc.function.name,
			);
			const matched =
				matchIndex >= 0
					? remainingResults.splice(matchIndex, 1)[0]
					: remainingResults.shift();
			if (!matched) {
				return {
					id: tc.id,
					name: tc.function.name,
					status: isTurnRunning ? "running" : "succeeded",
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
			id: `${msg.id}:result:${index}`,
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
	isTurnRunning: boolean,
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

		const toolSteps = extractMessageToolSteps(msg, isTurnRunning);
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
	isRunning: boolean,
): TurnView[] {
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

	return rawTurns.map((msgs, index) =>
		buildTurnView(msgs, isRunning && index === rawTurns.length - 1),
	);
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
