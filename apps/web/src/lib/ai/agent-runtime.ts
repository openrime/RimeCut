import {
	createAgentRuntime,
	SkillRegistry,
	ToolRegistry,
	type AgentRuntime,
	type AgentRuntimeConfig,
	type AgentTool,
	type AgentToolResult,
	type DurableAgentTool,
	type ExecutionReceipt,
	type AgentSessionStore,
} from "rimeagent";
import {
	createIndexedDBStores,
	type IndexedDBStores,
} from "rimeagent/adapters/web";
import { EditorCore } from "@/core";
import { withHeadlessCommandCapture } from "@/core/managers/headless-project-adapter";
import type { SessionDescriptor } from "@rimecut/api/headless";
import { useAISettingsStore } from "@/stores/ai-settings-store";
import { registerAllTools } from "@/lib/ai/tools";
import type { HostAgentTool } from "@/lib/ai/tools/annotations";
import { withToolCommandOrigin } from "@/lib/ai/tools/tool-context";
import { registerAllSkills, registerPluginSkills } from "@/lib/ai/skills";
import { registerAllRoles } from "@/lib/ai/roles/expert-roles";
import { buildTimelineContext } from "@/lib/ai/context/timeline-context";
import {
	boundTimelineContext,
	buildCompactSkillCatalogLayer,
	combineSkillAndRagContext,
	filterAgentToolsForBudget,
	resolveModelContextLength,
	selectRelevantSkillPromptLayers,
	summarizeAgentContext,
} from "@/lib/ai/context/context-management";
import {
	buildRagContext,
	buildErrorRecoveryContext,
} from "@/lib/ai/rag/retrieval";
import { RIMECUT_IDENTITY, RIMECUT_WORK_RULES } from "@/lib/ai/roles/identity";
import type { ToolFailure } from "@/lib/ai/rag/retrieval";
import type { ExpertRole } from "@/lib/ai/roles/expert-roles";

// Side-effect import: registers the Vercel AI SDK backend before any runtime
// LLM call. Must stay above all rimeagent runtime usage in this module.
import "@/lib/ai/llm-backend";

/**
 * Agent persistence layer, separate from RimeCut project documents, the
 * HeadlessSession command log, and OPFS media storage. IndexedDB name is
 * versioned so a future schema change can migrate deliberately.
 */
const AGENT_DB_NAME = "rimecut-agent-v1";

let storesPromise: Promise<IndexedDBStores> | null = null;

/** Lazily created singleton stores; concurrent callers share one open DB. */
export function getAgentStores(): Promise<IndexedDBStores> {
	if (!storesPromise) {
		storesPromise = createIndexedDBStores({ name: AGENT_DB_NAME }).catch(
			(err) => {
				storesPromise = null;
				throw err;
			},
		);
	}
	return storesPromise;
}

/** Deterministic per-project session ID — history/approvals/ledger resume on it. */
export function agentSessionIdForProject(projectId: string): string {
	return `rimecut-agent:${projectId}`;
}

/**
 * Refresh the global registries and return every tool — built-ins plus tools
 * contributed by skills (including plugin skills). Registration is idempotent
 * (each register* call clears and rebuilds its registry).
 */
export function assembleAgentTools(): AgentTool[] {
	registerAllRoles();
	registerAllTools();
	registerAllSkills();
	registerPluginSkills();
	return [...ToolRegistry.getAll(), ...SkillRegistry.getAllTools()];
}

const HOST_UNDOABLE_TOOLS: Record<string, true> = {
	add_sound_to_timeline: true,
	add_effect: true,
	add_element_effect: true,
	add_audio: true,
	add_text: true,
	add_video: true,
	delete_elements: true,
	duplicate_elements: true,
	move_element: true,
	set_element_volume: true,
	set_speed: true,
	split_element: true,
	trim_element: true,
	update_element: true,
	genai_generate_image: true,
	genai_generate_video: true,
	add_graphic: true,
	add_mask: true,
	batch_keyframes: true,
	remove_keyframe: true,
	upsert_keyframe: true,
	add_lut: true,
	apply_template: true,
	modify_template_params: true,
	replace_template_media: true,
	add_transition: true,
	remove_transition: true,
	set_transition_duration: true,
};

/** Stable host-owned capability used only by the UI mirror. */
export function isHostToolUndoable(
	name: string,
	argumentsJson?: string,
	result?: AgentToolResult,
): boolean {
	const registered = ToolRegistry.getAll()
		.concat(SkillRegistry.getAllTools())
		.find((tool) => tool.name === name) as HostAgentTool | undefined;
	const capability =
		registered?.hostUndoable ?? HOST_UNDOABLE_TOOLS[name] === true;
	if (typeof capability !== "function") return capability;
	try {
		const args: unknown = JSON.parse(argumentsJson ?? "{}");
		if (!args || typeof args !== "object" || Array.isArray(args)) return false;
		return capability(args as Record<string, unknown>, result);
	} catch {
		return false;
	}
}

export function hostSnapshotFromDescriptor(
	descriptor: Pick<SessionDescriptor, "projectId" | "revision">,
) {
	const { projectId, revision } = descriptor;
	return {
		authoritativeContext: {
			text: JSON.stringify({ projectId, revision }),
			producedBy: "host" as const,
		},
		externalStateBinding: {
			scopeId: projectId,
			version: String(revision.counter),
		},
	};
}

function getHostSnapshot() {
	const headless = EditorCore.getInstance().getHeadlessSession();
	if (!headless) return undefined;
	return hostSnapshotFromDescriptor(headless.describe());
}

export function asDurableTool(tool: HostAgentTool): DurableAgentTool {
	const { hostUndoable: _hostUndoable, ...durableTool } = tool;
	return {
		...durableTool,
		async execute(args) {
			const headless = EditorCore.getInstance().getHeadlessSession();
			const before = headless?.describe();
			const capturesWrites = tool.annotations?.readOnly !== true;
			const execution =
				headless && capturesWrites
					? await withHeadlessCommandCapture(
							headless,
							(origin) =>
								withToolCommandOrigin(origin, headless, () =>
									tool.execute(args),
								),
							before,
						)
					: { value: await tool.execute(args), commits: [], ambiguous: false };
			const { undoable: _undoable, ...durableResult } = execution.value;
			if (!before || execution.ambiguous || execution.commits.length === 0)
				return { result: durableResult };
			let continuous = execution.commits[0].before === before.revision.counter;
			for (let i = 1; i < execution.commits.length; i++)
				continuous &&=
					execution.commits[i - 1].after === execution.commits[i].before;
			if (!continuous) return { result: durableResult };
			const last = execution.commits[execution.commits.length - 1];
			const receipt: ExecutionReceipt = {
				operationId:
					execution.commits.length === 1
						? execution.commits[0].commandId
						: undefined,
				stateChange: {
					before: {
						scopeId: before.projectId,
						version: String(before.revision.counter),
					},
					after: { scopeId: before.projectId, version: String(last.after) },
				},
			};
			return { result: durableResult, receipt };
		},
	};
}

function llmConfigForRole(role: ExpertRole) {
	const {
		baseUrl,
		apiKey,
		model,
		provider,
		contextLength: configuredContextLength,
	} = useAISettingsStore.getState().getConfigForRole(role);
	const contextLength = resolveModelContextLength({
		provider,
		model,
		contextLength: configuredContextLength,
	});
	return {
		baseUrl,
		apiKey,
		model,
		provider,
		...(contextLength === undefined ? {} : { contextLength }),
	};
}

/**
 * Unbounded iteration budget (`Number.MAX_SAFE_INTEGER` satisfies rimeagent's
 * `Number.isSafeInteger(maxIterations)` contract while letting long-horizon
 * editing sessions run until completion, approval, error, or user stop).
 */
export const DEFAULT_AGENT_MAX_ITERATIONS = Number.MAX_SAFE_INTEGER;

export function buildRuntimeConfig(
	sessionId: string,
	sessionStore: AgentSessionStore,
	options: {
		expertRole: ExpertRole;
		initialMessages?: AgentRuntimeConfig["initialMessages"];
	},
): AgentRuntimeConfig {
	const initialLlmConfig = llmConfigForRole(options.expertRole);
	let activeRoleId: ExpertRole = options.expertRole;
	let activeContextLength = initialLlmConfig.contextLength;
	let lastUserMessage = "";
	const budgetTier = () => {
		const length = activeContextLength ?? 32_768;
		if (length < 32_768) {
			return { timeline: 800, skill: 600, rag: 1000, tools: 2000 };
		}
		if (length <= 32_768) {
			return { timeline: 1600, skill: 1200, rag: 2200, tools: 3500 };
		}
		if (length >= 500_000) {
			return { timeline: 6000, skill: 4000, rag: 8000, tools: 10000 };
		}
		return { timeline: 3000, skill: 2400, rag: 4500, tools: 5000 };
	};

	const tools = assembleAgentTools().map((tool) =>
		asDurableTool({
			...tool,
			hostUndoable:
				(tool as HostAgentTool).hostUndoable ?? isHostToolUndoable(tool.name),
		}),
	);

	return {
		sessionId,
		sessionStore,
		maxIterations: DEFAULT_AGENT_MAX_ITERATIONS,
		llmConfig: initialLlmConfig,
		expertRoleId: options.expertRole,
		activeRoleId: options.expertRole,
		tools,
		executor: { parallelReadOnly: true },
		identityPrompt: RIMECUT_IDENTITY,
		workRules: RIMECUT_WORK_RULES,
		customLayers: buildCompactSkillCatalogLayer(SkillRegistry.getAll()),
		initialMessages: options.initialMessages,
		hooks: {
			getHostSnapshot,
			buildDynamicContext: () =>
				boundTimelineContext(buildTimelineContext(), budgetTier().timeline),
			buildRagContext: (message, ragOptions) => {
				lastUserMessage = message;
				const tier = budgetTier();
				const skillContext = selectRelevantSkillPromptLayers(
					SkillRegistry.getAll(),
					{
						userMessage: message,
						activeRoleId,
						failedTools: ragOptions?.failedTools,
						appState: ragOptions?.appState,
						maxTokens: tier.skill,
					},
				);
				const ragContext = buildRagContext(message, ragOptions) ?? "";
				return combineSkillAndRagContext(skillContext, ragContext, tier.rag);
			},
			buildErrorRecovery: (failures: readonly ToolFailure[]) =>
				buildErrorRecoveryContext([...failures]) ?? "",
			summarizeContext: summarizeAgentContext,
			filterTools: (registeredTools, context) =>
				filterAgentToolsForBudget(registeredTools, {
					activeRoleId: context.activeRoleId,
					failures: context.failures,
					userMessage: lastUserMessage,
					skills: SkillRegistry.getAll(),
					maxTokens: budgetTier().tools,
				}),
			onRoleSwitch: (roleId) => {
				activeRoleId = roleId as ExpertRole;
				const nextConfig = llmConfigForRole(activeRoleId);
				activeContextLength = nextConfig.contextLength;
				return nextConfig;
			},
		},
	};
}

export async function createProjectAgentRuntime(
	sessionId: string,
	options: {
		expertRole: ExpertRole;
		initialMessages?: AgentRuntimeConfig["initialMessages"];
	},
): Promise<AgentRuntime> {
	const stores = await getAgentStores();
	return createAgentRuntime({
		...buildRuntimeConfig(sessionId, stores.sessionStore, options),
		sessionStore: stores.sessionStore,
		artifactStore: stores.artifactStore,
		ledger: stores.ledger,
	});
}

export type { AgentRuntime };
