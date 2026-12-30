import type { AgentMessage, ToolCall } from "rimeagent";

/** UI-owned metadata intentionally kept outside durable engine records. */
export interface HostToolResultSummary {
	readonly toolCallId?: string;
	readonly name: string;
	readonly success: boolean;
	readonly message: string;
	readonly undoable: boolean;
}

export type AgentInterruptedCause =
	| "cancelled"
	| "provider"
	| "context_overflow"
	| "tool_failure"
	| "interrupted";

export type AgentTurnOutcome =
	| { readonly kind: "completed"; readonly iterations?: number }
	| { readonly kind: "max_iterations"; readonly iterations?: number }
	| { readonly kind: "interrupted"; readonly cause: AgentInterruptedCause }
	| { readonly kind: "failed"; readonly message: string };

export interface AgentActiveProgress {
	readonly phase: "thinking" | "streaming" | "executing_tools";
	readonly iteration: number;
	readonly activeTools: readonly string[];
}

export type HostAgentMessage = Omit<
	AgentMessage,
	"toolCalls" | "toolResults" | "commandCheckpoint"
> & {
	readonly toolCalls?: ToolCall[];
	readonly toolResults?: HostToolResultSummary[];
	readonly commandCheckpoint?: number;
	/** UI-only flag marking runtime or transport error notices. */
	readonly isError?: boolean;
};
