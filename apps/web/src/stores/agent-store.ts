import { create } from "zustand";
import { persist } from "zustand/middleware";
import { nanoid } from "nanoid";
import type { AgentStatus, AgentRuntimeEvent, AgentRuntime } from "rimeagent";
import type {
	AgentActiveProgress,
	AgentInterruptedCause,
	AgentTurnOutcome,
	HostAgentMessage,
	HostToolResultSummary,
} from "@/lib/ai/host-message-types";
type AgentMessage = HostAgentMessage;
import type { ExpertRole } from "@/lib/ai/roles/expert-roles";
import { SWITCH_ROLE_TOOL_NAME } from "rimeagent";
import { EditorCore } from "@/core";
import type {
	TAgentHistory,
	TSerializedAgentMessage,
} from "@/lib/project/types";
import {
	createProjectAgentRuntime,
	agentSessionIdForProject,
	getAgentStores,
	isHostToolUndoable,
} from "@/lib/ai/agent-runtime";
import type { ToolCall } from "rimeagent";
import type { AgentSessionEntry } from "rimeagent";

const MAX_SERIALIZED_TURNS = 50;
let pendingLegacySeed: {
	sessionId: string;
	messages: AgentMessage[];
	expertRole: ExpertRole;
} | null = null;
let recoveryRevision = 0;
let runOperationRevision = 0;

/**
 * Durable pending approval. Persisted in the agent IndexedDB session history
 * (run_awaiting_approval + assistant toolCalls entries) and mirrored into
 * Zustand for the UI — never held only in memory.
 */
interface PendingApproval {
	runId: string;
	toolCallId: string;
}

function groupMessagesIntoTurns(messages: AgentMessage[]): AgentMessage[][] {
	const turns: AgentMessage[][] = [];
	let current: AgentMessage[] = [];
	for (const msg of messages) {
		if (msg.role === "user" && current.length > 0) {
			turns.push(current);
			current = [];
		}
		current.push(msg);
	}
	if (current.length > 0) turns.push(current);
	return turns;
}

interface AgentState {
	messages: AgentMessage[];
	status: AgentStatus;
	streamingContent: string;
	autoMode: boolean;
	expertRole: ExpertRole;
	isOpen: boolean;
	abortController: AbortController | null;
	/** Mirrored from the durable session store; source of truth is IndexedDB. */
	pendingApproval: PendingApproval | null;
	/** Interrupted run awaiting explicit user resume; durable in IndexedDB. */
	unfinishedRunId: string | null;
	/** Specific interruption cause for the current unfinished run. */
	interruptedCause: AgentInterruptedCause | null;
	/** Per-turn terminal status keyed by each turn's start message ID. */
	turnOutcomes: Record<string, AgentTurnOutcome>;
	/** Live execution phase/step/tool feedback while a run is active. */
	activeProgress: AgentActiveProgress | null;
	/** Session epoch; incremented to abandon an unresumable interrupted run. */
	sessionEpoch: number;
	activeRunId: string | null;
	recoveryError: string | null;

	sendMessage: (content: string) => Promise<void>;
	cancel: () => void;
	/** Reset UI messages only (e.g. when closing a project without changing session epoch). */
	clearMessages: () => void;
	/** User-driven chat reset: clears UI messages and starts a fresh session epoch unless blocked by recoveryError. */
	clearChat: () => void;
	setExpertRole: (role: ExpertRole) => void;
	setIsOpen: (open: boolean) => void;
	toggleOpen: () => void;
	undoTurn: (checkpointMessageId: string, turnStartMessageId: string) => void;
	getSerializableHistory: () => TAgentHistory;
	restoreHistory: (history: TAgentHistory) => void;
	/** User-driven approve/deny; resumes the suspended run. */
	decideApproval: (decision: "allow" | "deny") => Promise<void>;
	/** User-driven resume of an interrupted run (continue button). */
	resumeUnfinishedRun: () => Promise<void>;
	/** Abandon an interrupted run: start a fresh session epoch. */
	discardUnfinishedRun: () => void;
	/** Rehydrate pendingApproval/unfinishedRunId from the durable session store. */
	recoverRunState: () => Promise<void>;
}

/**
 * Session ID is stable per project, plus an epoch for explicit discard of an
 * unresumable interrupted run (the epoch persists via the store slice).
 */
function currentSessionId(epoch: number): string {
	const headless = EditorCore.getInstance().getHeadlessSession();
	const projectId = headless?.describe().projectId ?? "no-project";
	const base = agentSessionIdForProject(projectId);
	return epoch > 0 ? `${base}#e${epoch}` : base;
}

function appendMessage(
	set: (partial: Partial<AgentState>) => void,
	get: () => AgentState,
	message: AgentMessage,
) {
	set({ messages: [...get().messages, message] });
}

function toolCallSummary(
	toolCallId: string,
	name: string,
	result: { success: boolean; message: string; undoable?: boolean },
): HostToolResultSummary {
	return {
		toolCallId,
		name,
		success: result.success,
		message: result.message,
		undoable: result.success && (result.undoable ?? false),
	};
}

interface UnfinishedRun {
	runId: string;
	interruptedCause?: AgentInterruptedCause;
	awaitingApproval?: Extract<
		AgentSessionEntry,
		{ kind: "run_awaiting_approval" }
	>;
}

function findCurrentTurnStartId(
	messages: readonly AgentMessage[],
): string | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "user") return messages[i].id;
	}
	for (const msg of messages) {
		if (msg.role !== "tool") return msg.id;
	}
	return null;
}

/**
 * Analyzes durable session entries for the last run lacking a terminal
 * record (run_completed / run_failed). run_interrupted is NOT terminal —
 * rimeagent requires resume(runId) before any new run is accepted. Returns
 * the awaiting-approval entry when the run suspended at the approval gate
 * (approval UI), otherwise the bare runId (continue button).
 */
function analyzeUnfinishedRun(
	entries: AgentSessionEntry[],
): UnfinishedRun | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.kind !== "run_started") continue;
		const terminal = entries.some(
			(e) =>
				(e.kind === "run_completed" || e.kind === "run_failed") &&
				e.runId === entry.runId,
		);
		if (terminal) return null;
		const awaiting = [...entries]
			.reverse()
			.find(
				(
					e,
				): e is Extract<AgentSessionEntry, { kind: "run_awaiting_approval" }> =>
					e.kind === "run_awaiting_approval" && e.runId === entry.runId,
			);
		if (awaiting) {
			return { runId: entry.runId, awaitingApproval: awaiting };
		}
		const interrupted = [...entries]
			.reverse()
			.find(
				(e): e is Extract<AgentSessionEntry, { kind: "run_interrupted" }> =>
					e.kind === "run_interrupted" && e.runId === entry.runId,
			);
		return {
			runId: entry.runId,
			interruptedCause: interrupted?.cause ?? "interrupted",
		};
	}
	return null;
}

export const useAgentStore = create<AgentState>()(
	persist(
		(set, get) => ({
			messages: [],
			status: "idle",
			streamingContent: "",
			autoMode: false,
			expertRole: "director",
			isOpen: true,
			abortController: null,
			pendingApproval: null,
			unfinishedRunId: null,
			interruptedCause: null,
			turnOutcomes: {},
			activeProgress: null,
			sessionEpoch: 0,
			activeRunId: null,
			recoveryError: null,

			sendMessage: async (content: string) => {
				const state = get();
				if (
					state.status !== "idle" ||
					state.pendingApproval ||
					state.recoveryError
				)
					return;

				const initialSessionId = currentSessionId(state.sessionEpoch);
				const initialOpRevision = runOperationRevision;

				// rimeagent rejects a new run while the last one lacks a terminal
				// record (abort/crash leaves run_interrupted, which is NOT terminal).
				// Heal by resuming the interrupted run to completion first.
				if (state.unfinishedRunId) {
					const expectedResumeOpRevision = initialOpRevision + 1;
					await get().resumeUnfinishedRun();
					const afterResume = get();
					if (
						runOperationRevision !== expectedResumeOpRevision ||
						currentSessionId(afterResume.sessionEpoch) !== initialSessionId ||
						afterResume.unfinishedRunId ||
						afterResume.status !== "idle" ||
						afterResume.pendingApproval ||
						afterResume.recoveryError
					) {
						return;
					}
				}

				const opRevision = ++runOperationRevision;
				const opSessionId = currentSessionId(get().sessionEpoch);
				if (opSessionId !== initialSessionId) return;
				const opExpertRole = get().expertRole;
				const abortController = new AbortController();
				const isCurrentOp = () =>
					runOperationRevision === opRevision &&
					currentSessionId(get().sessionEpoch) === opSessionId;

				const userMessage: AgentMessage = {
					id: nanoid(),
					role: "user",
					content,
					createdAt: Date.now(),
				};
				const nextTurnOutcomes = { ...get().turnOutcomes };
				set({
					messages: [...get().messages, userMessage],
					status: "thinking",
					streamingContent: "",
					interruptedCause: null,
					turnOutcomes: nextTurnOutcomes,
					activeProgress: {
						phase: "thinking",
						iteration: 1,
						activeTools: [],
					},
					abortController,
				});

				let runtime: AgentRuntime;
				try {
					runtime = await createProjectAgentRuntime(opSessionId, {
						expertRole: opExpertRole,
					});
				} catch (err) {
					if (!isCurrentOp()) return;
					const message =
						(err as Error).message ?? "Failed to start agent runtime";
					appendMessage(set, get, errorMessage(message));
					set({
						status: "idle",
						abortController: null,
						activeRunId: null,
						activeProgress: null,
						turnOutcomes: {
							...get().turnOutcomes,
							[userMessage.id]: { kind: "failed", message },
						},
					});
					return;
				}

				if (!isCurrentOp()) {
					abortController.abort();
					return;
				}
				if (abortController.signal.aborted) {
					set({
						status: "idle",
						abortController: null,
						activeRunId: null,
						activeProgress: null,
						interruptedCause: null,
						turnOutcomes: {
							...get().turnOutcomes,
							[userMessage.id]: { kind: "interrupted", cause: "cancelled" },
						},
					});
					return;
				}

				await consumeRunEvents(
					set,
					get,
					runtime.run(content, abortController.signal),
					{
						isCurrentOp,
						signal: abortController.signal,
						turnStartMessageId: userMessage.id,
					},
				);
			},

			decideApproval: async (decision: "allow" | "deny") => {
				const { pendingApproval, abortController } = get();
				if (!pendingApproval) return;
				const opRevision = ++runOperationRevision;
				const opSessionId = currentSessionId(get().sessionEpoch);
				const opExpertRole = get().expertRole;
				const opController = new AbortController();
				const isCurrentOp = () =>
					runOperationRevision === opRevision &&
					currentSessionId(get().sessionEpoch) === opSessionId;

				// Escape action: independent of `status`; a wedged stream is
				// aborted before resuming from the durable approval state.
				abortController?.abort();
				const priorApproval = pendingApproval;
				set({
					status: "thinking",
					activeRunId: priorApproval.runId,
					pendingApproval: null,
					abortController: opController,
					activeProgress: {
						phase: "executing_tools",
						iteration: 1,
						activeTools: [],
					},
				});
				let approvalResolved = false;
				try {
					const runtime = await createProjectAgentRuntime(opSessionId, {
						expertRole: opExpertRole,
					});
					if (!isCurrentOp()) {
						opController.abort();
						return;
					}
					if (opController.signal.aborted) {
						set({
							status: "idle",
							abortController: null,
							activeRunId: null,
							activeProgress: null,
							pendingApproval: priorApproval,
						});
						return;
					}
					await runtime.resolveApproval(priorApproval.toolCallId, decision);
					approvalResolved = true;
					if (!isCurrentOp()) {
						opController.abort();
						return;
					}
					if (opController.signal.aborted) {
						set({
							status: "idle",
							abortController: null,
							activeRunId: null,
							activeProgress: null,
							unfinishedRunId: priorApproval.runId,
							interruptedCause: "cancelled",
						});
						return;
					}
					await consumeRunEvents(
						set,
						get,
						runtime.resume(priorApproval.runId, opController.signal),
						{ isCurrentOp, signal: opController.signal },
					);
				} catch (err) {
					if (!isCurrentOp()) return;
					appendMessage(
						set,
						get,
						errorMessage((err as Error).message ?? "Approval failed"),
					);
					// Restore the card when resolveApproval has not mutated durable
					// state; otherwise surface the run as resumable.
					set({
						status: "idle",
						abortController: null,
						activeRunId: null,
						activeProgress: null,
						...(approvalResolved
							? {
									unfinishedRunId: priorApproval.runId,
									interruptedCause: "interrupted" as const,
								}
							: { pendingApproval: priorApproval }),
					});
				}
			},

			recoverRunState: async () => {
				if (
					get().pendingApproval ||
					get().unfinishedRunId ||
					get().status !== "idle"
				) {
					return;
				}
				const revision = ++recoveryRevision;
				const sessionId = currentSessionId(get().sessionEpoch);
				let expectedSeed = pendingLegacySeed;
				const isCurrent = () =>
					recoveryRevision === revision &&
					currentSessionId(get().sessionEpoch) === sessionId &&
					pendingLegacySeed === expectedSeed;
				try {
					if (expectedSeed?.sessionId === sessionId) {
						await seedRuntimeSession(
							expectedSeed.messages,
							sessionId,
							expectedSeed.expertRole,
						);
						if (!isCurrent()) return;
						pendingLegacySeed = null;
						expectedSeed = null;
					}
					const stores = await getAgentStores();
					if (!isCurrent()) return;
					const snapshot = await stores.sessionStore.load(sessionId);
					if (!isCurrent()) return;
					set({ recoveryError: null });
					if (!snapshot) return;
					const unfinished = analyzeUnfinishedRun(snapshot.entries);
					if (!unfinished) return;
					if (unfinished.awaitingApproval) {
						set({
							pendingApproval: {
								runId: unfinished.runId,
								toolCallId: unfinished.awaitingApproval.toolCallId,
							},
						});
					} else {
						const cause = unfinished.interruptedCause ?? "interrupted";
						const startId = findCurrentTurnStartId(get().messages);
						set({
							unfinishedRunId: unfinished.runId,
							interruptedCause: cause,
							...(startId
								? {
										turnOutcomes: {
											...get().turnOutcomes,
											[startId]: { kind: "interrupted", cause },
										},
									}
								: {}),
						});
					}
				} catch (error) {
					if (!isCurrent()) return;
					set({
						recoveryError:
							error instanceof Error ? error.message : String(error),
					});
				}
			},

			resumeUnfinishedRun: async () => {
				const { unfinishedRunId, interruptedCause, abortController } = get();
				if (!unfinishedRunId) return;
				const opRevision = ++runOperationRevision;
				const opSessionId = currentSessionId(get().sessionEpoch);
				const opExpertRole = get().expertRole;
				const opController = new AbortController();
				const isCurrentOp = () =>
					runOperationRevision === opRevision &&
					currentSessionId(get().sessionEpoch) === opSessionId;

				// Escape action: independent of `status`. A wedged previous run
				// (stuck stream) is exactly what this recovers from — abort it,
				// then resume the durable run.
				abortController?.abort();
				const priorCause = interruptedCause ?? "interrupted";
				set({
					status: "thinking",
					activeRunId: unfinishedRunId,
					unfinishedRunId: null,
					interruptedCause: null,
					abortController: opController,
					activeProgress: {
						phase: "thinking",
						iteration: 1,
						activeTools: [],
					},
				});
				try {
					const runtime = await createProjectAgentRuntime(opSessionId, {
						expertRole: opExpertRole,
					});
					if (!isCurrentOp()) {
						opController.abort();
						return;
					}
					if (opController.signal.aborted) {
						set({
							status: "idle",
							abortController: null,
							activeRunId: null,
							activeProgress: null,
							unfinishedRunId,
							interruptedCause: "cancelled",
						});
						return;
					}
					await consumeRunEvents(
						set,
						get,
						runtime.resume(unfinishedRunId, opController.signal),
						{ isCurrentOp, signal: opController.signal },
					);
				} catch (err) {
					if (!isCurrentOp()) return;
					if (
						opController.signal.aborted &&
						(err as Error)?.name === "AbortError"
					) {
						set({
							status: "idle",
							abortController: null,
							activeRunId: null,
							activeProgress: null,
							unfinishedRunId,
							interruptedCause: "cancelled",
						});
						return;
					}
					appendMessage(
						set,
						get,
						errorMessage((err as Error).message ?? "Failed to resume run"),
					);
					// Restore the card (Discard stays reachable) and free input.
					set({
						status: "idle",
						abortController: null,
						activeRunId: null,
						activeProgress: null,
						unfinishedRunId,
						interruptedCause: priorCause,
					});
				}
			},

			discardUnfinishedRun: () => {
				const { unfinishedRunId, abortController } = get();
				if (!unfinishedRunId) return;
				// Escape action: independent of `status`. rimeagent exposes no
				// "cancel run" — an unresumable interrupted run blocks the session
				// forever. Abort any wedged stream, bump the epoch, and the next
				// runtime opens a fresh session ID; UI history is preserved.
				runOperationRevision += 1;
				recoveryRevision += 1;
				abortController?.abort();
				set({
					sessionEpoch: get().sessionEpoch + 1,
					unfinishedRunId: null,
					interruptedCause: null,
					activeRunId: null,
					activeProgress: null,
					status: "idle",
					streamingContent: "",
					abortController: null,
				});
			},

			cancel: () => {
				const { abortController, activeRunId, messages, turnOutcomes } = get();
				abortController?.abort();
				const startId = findCurrentTurnStartId(messages);
				set({
					status: "idle",
					streamingContent: "",
					abortController: null,
					activeProgress: null,
					interruptedCause: "cancelled",
					...(startId
						? {
								turnOutcomes: {
									...turnOutcomes,
									[startId]: { kind: "interrupted", cause: "cancelled" },
								},
							}
						: {}),
					// The aborted run stays resumable; surface the continue button.
					unfinishedRunId: activeRunId ?? get().unfinishedRunId,
				});
			},

			clearMessages: () => {
				const { abortController } = get();
				runOperationRevision += 1;
				recoveryRevision += 1;
				abortController?.abort();
				set({
					messages: [],
					streamingContent: "",
					status: "idle",
					abortController: null,
					activeRunId: null,
					unfinishedRunId: null,
					interruptedCause: null,
					pendingApproval: null,
					turnOutcomes: {},
					activeProgress: null,
				});
			},

			clearChat: () => {
				const { recoveryError, abortController, sessionEpoch } = get();
				if (recoveryError) return;
				runOperationRevision += 1;
				recoveryRevision += 1;
				abortController?.abort();
				set({
					messages: [],
					streamingContent: "",
					status: "idle",
					abortController: null,
					activeRunId: null,
					unfinishedRunId: null,
					interruptedCause: null,
					turnOutcomes: {},
					activeProgress: null,
					pendingApproval: null,
					sessionEpoch: sessionEpoch + 1,
				});
			},

			setExpertRole: (role) => set({ expertRole: role }),

			setIsOpen: (open) => set({ isOpen: open }),

			toggleOpen: () => set((s) => ({ isOpen: !s.isOpen })),

			undoTurn: async (
				checkpointMessageId: string,
				turnStartMessageId: string,
			) => {
				const { messages } = get();
				const msg = messages.find((m) => m.id === checkpointMessageId);
				if (msg?.commandCheckpoint === undefined) return;

				const editor = EditorCore.getInstance();
				const target = msg.commandCheckpoint;
				console.warn("[undo-turn] start", {
					target,
					current: editor.command.historyLength,
					canUndo: editor.command.canUndo(),
				});
				let steps = 0;
				try {
					while (editor.command.historyLength > target) {
						const depth = editor.command.historyLength;
						await editor.command.undo();
						if (editor.command.historyLength >= depth) return;
						steps++;
					}
				} catch (err) {
					console.warn("[undo-turn] undo step failed", {
						steps,
						error: err instanceof Error ? err.message : String(err),
					});
					return;
				}
				console.warn("[undo-turn] done", {
					steps,
					historyLength: editor.command.historyLength,
				});
				// Redoable entries would replay agent operations the user just
				// rolled back; drop them so Ctrl+Z/Ctrl+Y stays coherent.
				editor.command.clearRedo();

				const cutIndex = messages.findIndex((m) => m.id === turnStartMessageId);
				if (cutIndex >= 0) {
					const keptMessages = messages.slice(0, cutIndex);
					const keptIds = new Set(keptMessages.map((m) => m.id));
					const nextOutcomes: Record<string, AgentTurnOutcome> = {};
					for (const [id, outcome] of Object.entries(get().turnOutcomes)) {
						if (keptIds.has(id)) nextOutcomes[id] = outcome;
					}
					set({ messages: keptMessages, turnOutcomes: nextOutcomes });
				}
			},

			getSerializableHistory: (): TAgentHistory => {
				const { messages, expertRole } = get();
				const turns = groupMessagesIntoTurns(messages);
				const recentTurns =
					turns.length > MAX_SERIALIZED_TURNS
						? turns.slice(turns.length - MAX_SERIALIZED_TURNS)
						: turns;
				const serialized: TSerializedAgentMessage[] = recentTurns
					.flat()
					.map((m) => ({
						id: m.id,
						role: m.role,
						content: m.content,
						...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
						...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
						...(m.toolResults ? { toolResults: m.toolResults } : {}),
						...(m.commandCheckpoint !== undefined
							? { commandCheckpoint: m.commandCheckpoint }
							: {}),
						createdAt: m.createdAt,
					}));
				return { messages: serialized, expertRole };
			},

			restoreHistory: (history: TAgentHistory) => {
				const revision = ++recoveryRevision;
				runOperationRevision += 1;
				get().abortController?.abort();
				const sessionId = currentSessionId(get().sessionEpoch);
				const messages: AgentMessage[] = history.messages.map((m) => ({
					id: m.id,
					role: m.role,
					content: m.content,
					toolCalls: m.toolCalls,
					toolCallId: m.toolCallId,
					toolResults: m.toolResults,
					// A checkpoint is an address in the previous Session's undo stack.
					// Preserve the conversation without making that address executable.
					commandCheckpoint: undefined,
					createdAt: m.createdAt,
				}));
				set({
					messages,
					expertRole: history.expertRole,
					status: "idle",
					streamingContent: "",
					abortController: null,
					activeRunId: null,
					unfinishedRunId: null,
					pendingApproval: null,
					turnOutcomes: {},
					interruptedCause: null,
					activeProgress: null,
				});
				// Seed the runtime session store when the durable agent DB has no
				// history for this project (first open after the runtime migration).
				const seed = { sessionId, messages, expertRole: history.expertRole };
				pendingLegacySeed = seed;
				const isCurrent = () =>
					recoveryRevision === revision &&
					currentSessionId(get().sessionEpoch) === sessionId &&
					pendingLegacySeed === seed;
				void seedRuntimeSession(messages, sessionId, seed.expertRole).then(
					() => {
						if (!isCurrent()) return;
						pendingLegacySeed = null;
						set({ recoveryError: null });
					},
					(error: unknown) => {
						if (!isCurrent()) return;
						set({
							recoveryError:
								error instanceof Error ? error.message : String(error),
						});
					},
				);
			},
		}),
		{
			name: "agent-store",
			partialize: (state) => ({
				autoMode: state.autoMode,
				expertRole: state.expertRole,
				isOpen: state.isOpen,
				sessionEpoch: state.sessionEpoch,
			}),
		},
	),
);

/**
 * One-time seeding of the runtime session store from legacy project-saved
 * agent history. Runs only when the durable agent DB has no snapshot for the
 * current session; after this the runtime owns persistence and the project
 * document mirror is write-only (best-effort UI restore).
 */
async function seedRuntimeSession(
	messages: AgentMessage[],
	sessionId: string,
	expertRole: ExpertRole,
): Promise<void> {
	if (messages.length === 0) return;
	const stores = await getAgentStores();
	const existing = await stores.sessionStore.load(sessionId);
	if (existing && existing.entries.length > 0) return;
	await createProjectAgentRuntime(sessionId, {
		expertRole,
		initialMessages: messages,
	});
}

function errorMessage(message: string): AgentMessage {
	return {
		id: nanoid(),
		role: "assistant",
		content: `Error: ${message}`,
		isError: true,
		createdAt: Date.now(),
	};
}

/**
 * Test seam: run the event mirror against a detached state snapshot.
 */
export async function consumeRunEventsForTest(
	events: AsyncGenerator<AgentRuntimeEvent>,
): Promise<{
	messages: AgentMessage[];
	turnOutcomes: Record<string, AgentTurnOutcome>;
	interruptedCause: AgentInterruptedCause | null;
	unfinishedRunId: string | null;
	activeProgress: AgentActiveProgress | null;
}> {
	const state: {
		messages: AgentMessage[];
		turnOutcomes: Record<string, AgentTurnOutcome>;
		interruptedCause: AgentInterruptedCause | null;
		unfinishedRunId: string | null;
		activeProgress: AgentActiveProgress | null;
	} = {
		messages: [],
		turnOutcomes: {},
		interruptedCause: null,
		unfinishedRunId: null,
		activeProgress: null,
	};
	const set = (partial: Partial<AgentState>) => {
		Object.assign(state, partial);
	};
	const get = () => ({ ...state }) as AgentState;
	await consumeRunEvents(set, get, events);
	return state;
}

interface RunConsumerContext {
	isCurrentOp?: () => boolean;
	signal?: AbortSignal;
	turnStartMessageId?: string | null;
}

async function consumeRunEvents(
	set: (partial: Partial<AgentState>) => void,
	get: () => AgentState,
	events: AsyncGenerator<AgentRuntimeEvent>,
	context?: RunConsumerContext,
): Promise<void> {
	const isCurrentOp = context?.isCurrentOp ?? (() => true);
	const signal = context?.signal;
	const guardedSet = (partial: Partial<AgentState>) => {
		if (!isCurrentOp()) return;
		set(partial);
	};
	const guardedAppendMessage = (message: AgentMessage) => {
		if (!isCurrentOp()) return;
		appendMessage(set, get, message);
	};
	const scheduleFlush = (cb: FrameRequestCallback): number => {
		if (typeof requestAnimationFrame === "function") {
			return requestAnimationFrame(cb);
		}
		return Number(setTimeout(() => cb(Date.now()), 16));
	};
	const cancelScheduledFlush = (id: number) => {
		if (typeof cancelAnimationFrame === "function") {
			cancelAnimationFrame(id);
			return;
		}
		clearTimeout(id);
	};

	let accumulated = "";
	let pendingToolCalls: ToolCall[] = [];
	let activeToolCallIds = new Map<string, string>();
	let currentIteration = 1;
	let lastErrorText: string | null = null;
	let rafId: number | null = null;
	const flushStreaming = () => {
		rafId = null;
		if (!isCurrentOp() || signal?.aborted) return;
		guardedSet({
			status: "streaming",
			streamingContent: accumulated,
			activeProgress: {
				phase: "streaming",
				iteration: currentIteration,
				activeTools: [],
			},
		});
	};
	const cancelPendingFlush = () => {
		if (rafId !== null) {
			cancelScheduledFlush(rafId);
			rafId = null;
		}
	};
	const onAbort = () => cancelPendingFlush();
	signal?.addEventListener("abort", onAbort, { once: true });

	const setTurnOutcome = (outcome: AgentTurnOutcome) => {
		if (!isCurrentOp()) return;
		const startId =
			context?.turnStartMessageId ?? findCurrentTurnStartId(get().messages);
		if (!startId) return;
		guardedSet({
			turnOutcomes: {
				...(get().turnOutcomes ?? {}),
				[startId]: outcome,
			},
		});
	};

	const finish = () => {
		cancelPendingFlush();
		if (!isCurrentOp()) return;
		guardedSet({
			status: "idle",
			streamingContent: "",
			abortController: null,
			activeProgress: null,
		});
	};

	try {
		for await (const event of events) {
			if (!isCurrentOp()) {
				cancelPendingFlush();
				return;
			}
			switch (event.type) {
				case "run_started":
				case "run_resumed":
					guardedSet({
						activeRunId: event.runId,
						interruptedCause: null,
						activeProgress: {
							phase: "thinking",
							iteration: currentIteration,
							activeTools: [],
						},
					});
					break;

				case "iteration_start":
					currentIteration = event.payload.iteration + 1;
					guardedSet({
						activeProgress: {
							phase: "thinking",
							iteration: currentIteration,
							activeTools: [],
						},
					});
					break;

				case "text_delta":
					accumulated += event.payload.content;
					if (rafId === null && !signal?.aborted) {
						rafId = scheduleFlush(flushStreaming);
					}
					break;

				case "tool_calls_complete":
					pendingToolCalls = event.payload.toolCalls;
					break;

				case "message_end": {
					cancelPendingFlush();
					const hasToolCalls = pendingToolCalls.length > 0;
					activeToolCallIds = new Map(
						pendingToolCalls
							.filter((tc) => tc.function.name !== SWITCH_ROLE_TOOL_NAME)
							.map((tc) => [tc.id, tc.function.name]),
					);
					const assistantMsg: AgentMessage = {
						id: nanoid(),
						role: "assistant",
						content: accumulated || "",
						// Undo button + approval lookup key off toolCalls; the
						// checkpoint pins editor command history for undoTurn.
						toolCalls: hasToolCalls ? pendingToolCalls : undefined,
						commandCheckpoint: hasToolCalls
							? EditorCore.getInstance().command.historyLength
							: undefined,
						createdAt: Date.now(),
					};
					guardedAppendMessage(assistantMsg);
					accumulated = "";
					pendingToolCalls = [];
					guardedSet({
						status: "thinking",
						streamingContent: "",
						activeProgress:
							activeToolCallIds.size > 0
								? {
										phase: "executing_tools",
										iteration: currentIteration,
										activeTools: [...activeToolCallIds.values()],
									}
								: {
										phase: "thinking",
										iteration: currentIteration,
										activeTools: [],
									},
					});
					break;
				}

				case "tool_result": {
					const { toolCall, result } = event.payload;
					activeToolCallIds.delete(toolCall.id);
					const summaryResult = {
						...result,
						undoable:
							result.success &&
							isHostToolUndoable(
								toolCall.function.name,
								toolCall.function.arguments,
								result,
							),
					};
					const toolMsg: AgentMessage = {
						id: nanoid(),
						role: "tool",
						content: JSON.stringify(result),
						toolCallId: toolCall.id,
						createdAt: Date.now(),
					};
					guardedAppendMessage(toolMsg);
					// Attach the summary to the assistant message carrying the call.
					if (isCurrentOp()) {
						const { messages } = get();
						const owner = [...messages]
							.reverse()
							.find(
								(m) =>
									m.role === "assistant" &&
									m.toolCalls?.some((tc) => tc.id === toolCall.id),
							);
						if (owner) {
							guardedSet({
								messages: messages.map((m) =>
									m.id === owner.id
										? {
												...m,
												toolCalls: m.toolCalls,
												toolResults: [
													...(m.toolResults ?? []),
													toolCallSummary(
														toolCall.id,
														toolCall.function.name,
														summaryResult,
													),
												],
											}
										: m,
								),
							});
						}
					}
					guardedSet({
						activeProgress:
							activeToolCallIds.size > 0
								? {
										phase: "executing_tools",
										iteration: currentIteration,
										activeTools: [...activeToolCallIds.values()],
									}
								: {
										phase: "thinking",
										iteration: currentIteration,
										activeTools: [],
									},
					});
					if (summaryResult.undoable && isCurrentOp()) {
						const editor = EditorCore.getInstance();
						queueMicrotask(() => {
							if (!isCurrentOp()) return;
							editor.scenes.forceNotify();
							editor.timeline.forceNotify();
						});
					}
					break;
				}

				case "role_switch":
					// Runtime resolved the role switch; mirror the active role badge.
					break;

				case "run_awaiting_approval":
					guardedSet({
						activeRunId: null,
						pendingApproval: {
							runId: event.runId,
							toolCallId: event.payload.toolCallId,
						},
					});
					finish();
					return;

				case "proposal":
					// Proposal artifacts render from artifactStore on demand; no-op here.
					break;

				case "run_completed": {
					const isMaxIterations = event.payload.reason === "max_iterations";
					setTurnOutcome(
						isMaxIterations
							? { kind: "max_iterations", iterations: event.payload.iterations }
							: { kind: "completed", iterations: event.payload.iterations },
					);
					guardedSet({
						activeRunId: null,
						pendingApproval: null,
						unfinishedRunId: null,
						interruptedCause: null,
					});
					finish();
					return;
				}

				case "run_failed": {
					const failureText = event.payload.error.message;
					if (lastErrorText !== failureText) {
						guardedAppendMessage(errorMessage(failureText));
						lastErrorText = failureText;
					}
					setTurnOutcome({ kind: "failed", message: failureText });
					guardedSet({
						activeRunId: null,
						pendingApproval: null,
						unfinishedRunId: null,
						interruptedCause: null,
					});
					finish();
					return;
				}

				case "run_interrupted": {
					// Interrupted runs stay resumable (durable run_interrupted is not
					// terminal in rimeagent); surface the continue button.
					const cause: AgentInterruptedCause =
						get().interruptedCause === "cancelled" &&
						event.payload.cause === "interrupted"
							? "cancelled"
							: event.payload.cause;
					setTurnOutcome({ kind: "interrupted", cause });
					guardedSet({
						activeRunId: null,
						unfinishedRunId: event.runId,
						interruptedCause: cause,
					});
					finish();
					return;
				}

				case "error":
					// Provider/stream errors surface as a chat message but are NOT
					// terminal here: rimeagent follows with run_interrupted (or
					// run_failed) which owns the recovery semantics. Returning now
					// would swallow that event and hide the resume button.
					lastErrorText = event.payload.message;
					guardedAppendMessage(errorMessage(event.payload.message));
					break;
			}
		}
		if (!isCurrentOp()) {
			cancelPendingFlush();
			return;
		}
		// Stream exhausted without a terminal run event (unexpected close):
		// treat the active run as interrupted so the resume button surfaces.
		const { activeRunId } = get();
		if (activeRunId) {
			const cause: AgentInterruptedCause =
				get().interruptedCause === "cancelled" ? "cancelled" : "interrupted";
			setTurnOutcome({ kind: "interrupted", cause });
			guardedSet({
				activeRunId: null,
				unfinishedRunId: activeRunId,
				interruptedCause: cause,
			});
		}
		finish();
	} catch (err) {
		if (!isCurrentOp()) {
			cancelPendingFlush();
			return;
		}
		if ((err as Error).name !== "AbortError") {
			const message = (err as Error).message ?? "Unknown error";
			if (lastErrorText !== message) {
				guardedAppendMessage(errorMessage(message));
				lastErrorText = message;
			}
			// Generator threw before a terminal event; keep the run resumable.
			const { activeRunId } = get();
			if (activeRunId) {
				setTurnOutcome({ kind: "interrupted", cause: "provider" });
				guardedSet({
					activeRunId: null,
					unfinishedRunId: activeRunId,
					interruptedCause: "provider",
				});
			} else {
				setTurnOutcome({ kind: "failed", message });
			}
		} else if (get().activeRunId) {
			const { activeRunId } = get();
			setTurnOutcome({ kind: "interrupted", cause: "cancelled" });
			guardedSet({
				activeRunId: null,
				unfinishedRunId: activeRunId,
				interruptedCause: "cancelled",
			});
		}
		finish();
	} finally {
		signal?.removeEventListener("abort", onAbort);
		cancelPendingFlush();
	}
}

/** Locate the tool name/args for a pending approval from persisted messages. */
export function findPendingToolCall(
	messages: AgentMessage[],
	toolCallId: string,
): ToolCall | undefined {
	for (const m of [...messages].reverse()) {
		if (m.role !== "assistant") continue;
		const call = m.toolCalls?.find((tc) => tc.id === toolCallId);
		if (call) return call;
	}
	return undefined;
}

export { SWITCH_ROLE_TOOL_NAME };
