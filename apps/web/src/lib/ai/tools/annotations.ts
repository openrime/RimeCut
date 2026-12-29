import type {
	AgentTool,
	AgentToolAnnotations,
	AgentToolResult,
} from "rimeagent";

export type HostUndoCapability =
	| boolean
	| ((args: Record<string, unknown>, result?: AgentToolResult) => boolean);

/** Host-only UI capability; stripped before durable engine execution. */
export type HostAgentTool = AgentTool & {
	readonly hostUndoable?: HostUndoCapability;
};

/** Read-only query: parallel-safe, repeatable, no approval. */
export const READ_ANNOTATIONS: AgentToolAnnotations = {
	readOnly: true,
	destructive: false,
	idempotent: true,
	requiresApproval: false,
	executionMode: "parallel",
};

/** Playback state changes are serial writes, independent of project revision. */
export const PLAYBACK_ANNOTATIONS: AgentToolAnnotations = {
	readOnly: false,
	destructive: false,
	idempotent: true,
	requiresApproval: false,
	executionMode: "serial",
};

/** Editable timeline mutation: serial, re-executable safely, no approval gate. */
export const EDIT_ANNOTATIONS: AgentToolAnnotations = {
	readOnly: false,
	destructive: false,
	idempotent: false,
	requiresApproval: false,
	executionMode: "serial",
};

/** Destructive or costed operation: serial + user approval before effect. */
export const APPROVAL_ANNOTATIONS: AgentToolAnnotations = {
	readOnly: false,
	destructive: true,
	idempotent: false,
	requiresApproval: true,
	executionMode: "serial",
};

/**
 * History navigation mutates project state indirectly (replays/applies inverse
 * commands) and must never interleave with reads or writes of the same batch.
 */
export const HISTORY_ANNOTATIONS: AgentToolAnnotations = {
	readOnly: false,
	destructive: false,
	idempotent: false,
	requiresApproval: false,
	executionMode: "serial",
};

/**
 * Remote call without local project mutation (GenAI prompt drafting): a write
 * in policy terms (external side effect) but not destructive to the project.
 */
export const REMOTE_WRITE_ANNOTATIONS: AgentToolAnnotations = {
	readOnly: false,
	destructive: false,
	idempotent: false,
	requiresApproval: false,
	executionMode: "serial",
};

export type { AgentTool };
