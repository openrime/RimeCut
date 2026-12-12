import type { AgentMessage, ToolCall } from "rimeagent";

/** UI-owned metadata intentionally kept outside durable engine records. */
export interface HostToolResultSummary {
	readonly name: string;
	readonly success: boolean;
	readonly message: string;
	readonly undoable: boolean;
}

export type HostAgentMessage = Omit<
	AgentMessage,
	"toolCalls" | "toolResults" | "commandCheckpoint"
> & {
	readonly toolCalls?: ToolCall[];
	readonly toolResults?: HostToolResultSummary[];
	readonly commandCheckpoint?: number;
};
