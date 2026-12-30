import { afterEach, describe, expect, test } from "bun:test";
import {
	agentToolToDefinition,
	createAgentRuntime,
	InMemoryArtifactStore,
	InMemoryLedger,
	InMemorySessionStore,
	registerLLMBackendFor,
	SkillRegistry,
	SWITCH_ROLE_TOOL_NAME,
	type AgentLLMConfig,
	type AgentRuntimeEvent,
	type AgentSkill,
	type OpenAIMessage,
	type StreamChunk,
	type ToolDefinition,
} from "rimeagent";
import {
	asDurableTool,
	assembleAgentTools,
	buildRuntimeConfig,
} from "@/lib/ai/agent-runtime";
import {
	boundTimelineContext,
	buildCompactSkillCatalogLayer,
	filterAgentToolsForBudget,
	resolveModelContextLength,
	selectRelevantSkillPromptLayers,
	summarizeAgentContext,
} from "@/lib/ai/context/context-management";
import { adaptPluginSkill } from "@/lib/ai/skills";
import { useAISettingsStore } from "@/stores/ai-settings-store";
import { panoramaFeatureModule } from "@rimecut/plugin-panorama";
import { gyroStabilizerFeatureModule } from "@rimecut/plugin-gyro-stabilizer";
import { trackingFeatureModule } from "@rimecut/plugin-tracking";

const originalAISettings = useAISettingsStore.getState();

afterEach(() => {
	useAISettingsStore.setState(originalAISettings);
});

async function collectEvents(
	stream: AsyncGenerator<AgentRuntimeEvent>,
): Promise<AgentRuntimeEvent[]> {
	const events: AgentRuntimeEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

async function registerPublicPluginSkills(): Promise<void> {
	for (const mod of [
		panoramaFeatureModule,
		gyroStabilizerFeatureModule,
		trackingFeatureModule,
	]) {
		for (const handler of mod.getHandlers?.() ?? []) {
			if (handler.point === "ai.skills") {
				const skills = await handler.handle(undefined as never);
				for (const skill of skills) {
					SkillRegistry.register(adaptPluginSkill(skill));
				}
			}
		}
	}
}

describe("resolveModelContextLength", () => {
	test("recognizes modern hosted families and explicit suffixes while keeping local/unknown conservative", () => {
		expect(
			resolveModelContextLength({ provider: "openai", model: "gpt-4.1" }),
		).toBe(128_000);
		expect(
			resolveModelContextLength({
				provider: "custom",
				model: "openai/gpt-4o-mini",
			}),
		).toBe(128_000);
		expect(
			resolveModelContextLength({
				provider: "anthropic",
				model: "claude-sonnet-4-20250514",
			}),
		).toBe(200_000);
		expect(
			resolveModelContextLength({
				provider: "deepseek",
				model: "deepseek-chat",
			}),
		).toBe(64_000);
		expect(
			resolveModelContextLength({
				provider: "custom",
				model: "google/gemini-2.5-pro:free",
			}),
		).toBe(128_000);
		expect(
			resolveModelContextLength({
				provider: "custom",
				model: "moonshot-v1-128k",
			}),
		).toBe(128_000);
		expect(
			resolveModelContextLength({
				provider: "custom",
				model: "moonshot-v1-8k",
			}),
		).toBe(8_192);
		expect(
			resolveModelContextLength({ provider: "local", model: "gpt-4.1" }),
		).toBeUndefined();
		expect(
			resolveModelContextLength({ provider: "openai", model: "gpt-4" }),
		).toBeUndefined();
		expect(
			resolveModelContextLength({
				provider: "custom",
				model: "my-custom-32b",
			}),
		).toBeUndefined();
		expect(
			resolveModelContextLength({
				provider: "local",
				model: "llama3",
				contextLength: 65_536,
			}),
		).toBe(65_536);
	});
});

describe("skill catalog, dynamic selection, and bounded timeline context", () => {
	test("compact skill catalog replaces all full skill prompt essays on idle prompts", async () => {
		assembleAgentTools();
		await registerPublicPluginSkills();
		const skills = SkillRegistry.getAll();
		const fullChars = SkillRegistry.getAllPromptLayers().reduce(
			(sum, layer) => sum + layer.content.length,
			0,
		);
		const catalog = buildCompactSkillCatalogLayer(skills);
		expect(catalog).toHaveLength(1);
		expect(catalog[0].content.length).toBeLessThan(fullChars / 4);
		expect(
			selectRelevantSkillPromptLayers(skills, { userMessage: "你好" }),
		).toBe("");
	});

	test("selects relevant built-in and dynamically registered plugin skills by query or failure", () => {
		const pluginSkill: AgentSkill = {
			id: "acme-chroma",
			name: "Chroma Keying",
			description: "Green screen background removal",
			toolRefs: ["set_chroma_key"],
			promptLayers: [
				{
					id: "skill-acme-chroma",
					priority: 35,
					content: "## Chroma Keying\nAdjust spill suppression cleanly.",
				},
			],
		};
		const byQuery = selectRelevantSkillPromptLayers([pluginSkill], {
			userMessage: "clean up green screen background",
		});
		expect(byQuery).toContain("Chroma Keying");

		const byFailure = selectRelevantSkillPromptLayers([pluginSkill], {
			userMessage: "try again",
			failedTools: ["set_chroma_key"],
		});
		expect(byFailure).toContain("spill suppression");
	});

	test("boundTimelineContext leaves short timelines intact and truncates oversized ones on line boundaries", () => {
		expect(boundTimelineContext(null)).toBeNull();
		const short = "Line 1\nLine 2";
		expect(boundTimelineContext(short, 100)).toBe(short);

		const huge = Array.from(
			{ length: 200 },
			(_, index) => `    [${index}] "Clip ${index}" 0.00s ~ 5.00s`,
		).join("\n");
		const bounded = boundTimelineContext(huge, 200);
		expect(bounded).not.toBeNull();
		if (bounded === null) throw new Error("expected bounded timeline");
		expect(bounded.length).toBeLessThanOrEqual(200 * 4);
		expect(bounded).toContain("call get_timeline");
	});
});

describe("summarizeAgentContext", () => {
	test("extracts confirmed tool outcomes, failures, and artifacts into a bounded 8-field summary", () => {
		const summary = summarizeAgentContext({
			messages: [
				{
					id: "u1",
					role: "user",
					content: "Trim clip A and add cross dissolve",
					createdAt: 1,
				},
				{
					id: "a1",
					role: "assistant",
					content: "",
					toolCalls: [
						{
							id: "tc1",
							type: "function",
							function: { name: "trim_element", arguments: "{}" },
						},
						{
							id: "tc2",
							type: "function",
							function: { name: "add_transition", arguments: "{}" },
						},
					],
					createdAt: 2,
				},
				{
					id: "t1",
					role: "tool",
					toolCallId: "tc1",
					content: JSON.stringify({
						success: true,
						message: "Trimmed clip A",
						artifactId: "context:s:t1",
					}),
					createdAt: 3,
				},
				{
					id: "t2",
					role: "tool",
					toolCallId: "tc2",
					content: JSON.stringify({
						success: false,
						message: "Elements are not adjacent",
					}),
					createdAt: 4,
				},
				{
					id: "a2",
					role: "assistant",
					content: "Trimmed clip A; need to close the gap first.",
					createdAt: 5,
				},
			],
		});

		expect(Object.keys(summary).sort()).toEqual([
			"completedWork",
			"constraints",
			"decisions",
			"failedTools",
			"goal",
			"nextSteps",
			"openQuestions",
			"references",
		]);
		expect(summary.goal).toBe("Trim clip A and add cross dissolve");
		expect(summary.completedWork).toEqual(["trim_element: Trimmed clip A"]);
		expect(summary.failedTools).toEqual([
			"add_transition: Elements are not adjacent",
		]);
		expect(summary.references).toEqual(["trim_element artifact=context:s:t1"]);
		expect(summary.decisions).toEqual([
			"Trimmed clip A; need to close the gap first.",
		]);
	});

	test("retains intervening user instructions across 3+ user messages and repeated compactions within bounded constraints", () => {
		const pass1 = summarizeAgentContext({
			messages: [
				{
					id: "u1",
					role: "user",
					content: "Edit this video",
					createdAt: 1,
				},
				{
					id: "a1",
					role: "assistant",
					content: "Loaded timeline.",
					createdAt: 2,
				},
				{
					id: "u2",
					role: "user",
					content: "Keep the original audio unchanged",
					createdAt: 3,
				},
				{
					id: "a2",
					role: "assistant",
					content: "Understood.",
					createdAt: 4,
				},
				{
					id: "u3",
					role: "user",
					content: "Use short transitions",
					createdAt: 5,
				},
			],
		});

		expect(pass1.goal).toBe("Edit this video");
		expect(pass1.constraints).toEqual(["Keep the original audio unchanged"]);
		expect(pass1.nextSteps).toEqual(["User request: Use short transitions"]);

		// Repeated compaction promotes the prior latest user request into constraints
		// while preserving new intervening user restrictions and the new latest request.
		const pass2 = summarizeAgentContext({
			previousSummary: pass1,
			messages: [
				{
					id: "u4",
					role: "user",
					content: "Do not crop the 16:9 frame",
					createdAt: 6,
				},
				{
					id: "u5",
					role: "user",
					content: "Add a subtle fade out at the end",
					createdAt: 7,
				},
			],
		});

		expect(pass2.goal).toBe("Edit this video");
		expect(pass2.constraints).toEqual([
			"Keep the original audio unchanged",
			"Use short transitions",
			"Do not crop the 16:9 frame",
		]);
		expect(pass2.nextSteps).toEqual([
			"User request: Add a subtle fade out at the end",
		]);

		// Incremental one-turn-per-compaction produces the exact same summary.
		const allRequests = [
			"Edit this video",
			"Keep the original audio unchanged",
			"Use short transitions",
			"Do not crop the 16:9 frame",
			"Add a subtle fade out at the end",
		];
		let incremental = summarizeAgentContext({
			messages: [
				{ id: "inc-0", role: "user", content: allRequests[0], createdAt: 1 },
			],
		});
		for (let i = 1; i < allRequests.length; i++) {
			incremental = summarizeAgentContext({
				previousSummary: incremental,
				messages: [
					{
						id: `inc-${i}`,
						role: "user",
						content: allRequests[i],
						createdAt: i + 1,
					},
				],
			});
		}
		expect(incremental.goal).toBe(pass2.goal);
		expect(incremental.constraints).toEqual(pass2.constraints);
		expect(incremental.nextSteps).toEqual(pass2.nextSteps);

		// Many intervening instructions stay bounded to SUMMARY_LIMITS.constraints (8).
		let rolling = pass2;
		for (let i = 1; i <= 10; i++) {
			rolling = summarizeAgentContext({
				previousSummary: rolling,
				messages: [
					{
						id: `extra-${i}`,
						role: "user",
						content: `Constraint number ${i}`,
						createdAt: 100 + i,
					},
				],
			});
		}
		expect(rolling.constraints.length).toBeLessThanOrEqual(8);
		expect(rolling.constraints).toContain("Constraint number 9");
		expect(rolling.nextSteps).toEqual(["User request: Constraint number 10"]);
	});

	test("respects abort signal", () => {
		const controller = new AbortController();
		controller.abort();
		expect(() =>
			summarizeAgentContext({
				messages: [{ id: "u1", role: "user", content: "hi", createdAt: 1 }],
				signal: controller.signal,
			}),
		).toThrow();
	});
});

describe("filterAgentToolsForBudget", () => {
	test("returns only registered names within token budget while preserving failures and query-matched plugin tools", async () => {
		const builtIns = assembleAgentTools();
		await registerPublicPluginSkills();
		const fullDefs: ToolDefinition[] = [
			...builtIns.map(agentToolToDefinition),
			...SkillRegistry.getAllTools().map(agentToolToDefinition),
			{
				type: "function" as const,
				function: {
					name: SWITCH_ROLE_TOOL_NAME,
					description: "Switch role",
					parameters: { type: "object" as const, properties: {} },
				},
			},
		];
		const uniqueDefs = [
			...new Map(fullDefs.map((def) => [def.function.name, def])).values(),
		];

		const filtered = filterAgentToolsForBudget(uniqueDefs, {
			activeRoleId: "director",
			failures: [{ toolName: "set_stabilization" }],
			userMessage: "把这个全景视频改成小行星视角",
			skills: SkillRegistry.getAll(),
			maxTokens: 3500,
		});

		const registeredSet = new Set(uniqueDefs.map((def) => def.function.name));
		expect(filtered.every((name) => registeredSet.has(name))).toBe(true);
		expect(filtered).toContain(SWITCH_ROLE_TOOL_NAME);
		expect(filtered).toContain("get_timeline");
		expect(filtered).toContain("set_stabilization");
		expect(filtered).toContain("set_panorama_mode");

		const keptDefs = uniqueDefs.filter((def) =>
			filtered.includes(def.function.name),
		);
		const keptTokens = Math.ceil(JSON.stringify(keptDefs).length / 4);
		expect(keptTokens).toBeLessThanOrEqual(3600);
	});
});

describe("end-to-end rimeagent context budget regression (32k default window)", () => {
	test("multi-turn history compacts and single-turn overflow recovers via filterTools instead of failing at 30720", async () => {
		const baseUrl = "http://context-budget-regression.invalid/v1";
		useAISettingsStore.setState({
			llmProvider: "custom",
			llmBaseUrl: baseUrl,
			llmApiKey: "test-key",
			// Unrecognized model forces rimeagent's 32,768 default window
			// (28,672 initial input budget; 30,720 after output-reserve halving).
			llmModel: "unknown-32k-model",
			roleOverrides: {},
		});

		const seenRequests: Array<{
			messages: OpenAIMessage[];
			toolCount: number;
		}> = [];
		let callCount = 0;

		const dispose = registerLLMBackendFor(
			(config: AgentLLMConfig) => config.baseUrl === baseUrl,
			{
				type: "context-budget-test",
				async *streamChat(
					_config: AgentLLMConfig,
					messages: OpenAIMessage[],
					_signal?: AbortSignal,
					tools?: ToolDefinition[],
				): AsyncGenerator<StreamChunk> {
					callCount++;
					seenRequests.push({ messages, toolCount: tools?.length ?? 0 });
					// Turn 1 triggers a burst of 8 read tool calls (~16.4k tokens) so
					// the single protected turn exceeds 30,720 tokens with all 104 tools,
					// proving attempt-3 filterTools recovers cleanly instead of failing.
					if (callCount === 1) {
						yield {
							type: "tool_calls_complete",
							toolCalls: Array.from({ length: 8 }, (_, index) => ({
								id: `burst-${index}`,
								type: "function" as const,
								function: {
									name: "big_read_probe",
									arguments: JSON.stringify({ index }),
								},
							})),
						};
						yield { type: "done" };
						return;
					}
					yield { type: "content_delta", delta: `reply-${callCount}` };
					yield { type: "done" };
				},
			},
		);

		try {
			const sessionStore = new InMemorySessionStore();
			const artifactStore = new InMemoryArtifactStore();
			const ledger = new InMemoryLedger();

			const makeRuntime = async () => {
				const cfg = buildRuntimeConfig("budget-repro", sessionStore, {
					expertRole: "director",
				});
				await registerPublicPluginSkills();
				const pluginTools = SkillRegistry.getAllTools().map((tool) =>
					asDurableTool(tool),
				);
				const probeTool = asDurableTool({
					name: "big_read_probe",
					description: "Read-only fixture returning a large payload",
					parameters: {
						type: "object",
						properties: { index: { type: "number" } },
					},
					annotations: {
						readOnly: true,
						destructive: false,
						idempotent: true,
						requiresApproval: false,
						executionMode: "parallel",
					},
					async execute(args) {
						return {
							success: true,
							message: `probe-${args.index}: ${"x".repeat(7800)}`,
						};
					},
				});
				const deduped = [
					...new Map(
						[...cfg.tools, ...pluginTools, probeTool].map((tool) => [
							tool.name,
							tool,
						]),
					).values(),
				];
				return createAgentRuntime({
					...cfg,
					tools: deduped,
					customLayers: buildCompactSkillCatalogLayer(SkillRegistry.getAll()),
					artifactStore,
					ledger,
				});
			};

			// Turn 1: heavy 8-tool burst (> 31k tokens with all 104 tools) must
			// recover via attempt-3 filterTools instead of throwing context_overflow.
			const turn1Events = await collectEvents(
				(await makeRuntime()).run("帮我分析时间线并把全景视频改成小行星视角"),
			);
			expect(turn1Events.at(-1)?.type).toBe("run_completed");
			expect(turn1Events.some((event) => event.type === "error")).toBe(false);
			expect(seenRequests).toHaveLength(2);
			// Call 1 had all tools; call 2 narrowed tools via filterTools on attempt 3.
			expect(seenRequests[0].toolCount).toBeGreaterThan(90);
			expect(seenRequests[1].toolCount).toBeLessThan(40);

			// Turn 2: triggers a fresh tool batch (1 tiny call) so Turn 1's large
			// batch is no longer protected; Turn 3 then compacts Turn 1's heavy
			// history via summarizeContext and restores full >90 tool availability!
			const turn2Events = await collectEvents(
				(await makeRuntime()).run("接下来继续剪辑"),
			);
			expect(turn2Events.at(-1)?.type).toBe("run_completed");

			const snapshot = await sessionStore.load("budget-repro");
			expect(
				snapshot?.entries.some((entry) => entry.kind === "compaction"),
			).toBe(true);
		} finally {
			dispose();
		}
	});

	test("multi-turn text conversation compacts automatically via summarizeContext without losing tools", async () => {
		const baseUrl = "http://context-compaction-multi.invalid/v1";
		useAISettingsStore.setState({
			llmProvider: "custom",
			llmBaseUrl: baseUrl,
			llmApiKey: "test-key",
			llmModel: "unknown-32k-model",
			roleOverrides: {},
		});

		const toolCounts: number[] = [];
		let turnIndex = 0;
		const dispose = registerLLMBackendFor(
			(config: AgentLLMConfig) => config.baseUrl === baseUrl,
			{
				type: "context-compaction-test",
				async *streamChat(
					_config: AgentLLMConfig,
					_messages: OpenAIMessage[],
					_signal?: AbortSignal,
					tools?: ToolDefinition[],
				): AsyncGenerator<StreamChunk> {
					turnIndex++;
					toolCounts.push(tools?.length ?? 0);
					// Produce ~3,500 tokens per assistant reply so 3 turns exceed
					// triggerTokens (22,937) on the 32k default window.
					yield {
						type: "content_delta",
						delta: `Turn ${turnIndex} plan: ${"edit details ".repeat(1100)}`,
					};
					yield { type: "done" };
				},
			},
		);

		try {
			const sessionStore = new InMemorySessionStore();
			const artifactStore = new InMemoryArtifactStore();
			const ledger = new InMemoryLedger();
			const makeRuntime = () =>
				createAgentRuntime({
					...buildRuntimeConfig("compaction-multi", sessionStore, {
						expertRole: "director",
					}),
					artifactStore,
					ledger,
				});

			let compacted = false;
			for (let i = 1; i <= 4; i++) {
				const events = await collectEvents(
					makeRuntime().run(`请继续处理第 ${i} 段素材`),
				);
				expect(events.at(-1)?.type).toBe("run_completed");
				if (events.some((event) => event.type === "compaction_completed")) {
					compacted = true;
				}
			}

			expect(compacted).toBe(true);
			expect(toolCounts.every((count) => count > 90)).toBe(true);
			const snapshot = await sessionStore.load("compaction-multi");
			expect(
				snapshot?.entries.some((entry) => entry.kind === "compaction"),
			).toBe(true);
		} finally {
			dispose();
		}
	});

	test("retains intervening user instructions across repeated automatic runtime compactions", async () => {
		const baseUrl = "http://context-compaction-constraints.invalid/v1";
		useAISettingsStore.setState({
			llmProvider: "custom",
			llmBaseUrl: baseUrl,
			llmApiKey: "test-key",
			llmModel: "unknown-32k-model",
			roleOverrides: {},
		});

		let latestMessages: OpenAIMessage[] = [];
		let turnIndex = 0;
		const dispose = registerLLMBackendFor(
			(config: AgentLLMConfig) => config.baseUrl === baseUrl,
			{
				type: "context-compaction-constraints-test",
				async *streamChat(
					_config: AgentLLMConfig,
					messages: OpenAIMessage[],
				): AsyncGenerator<StreamChunk> {
					turnIndex++;
					latestMessages = messages;
					yield {
						type: "content_delta",
						delta: `Step ${turnIndex}: ${"timeline adjustment notes ".repeat(1100)}`,
					};
					yield { type: "done" };
				},
			},
		);

		try {
			const sessionStore = new InMemorySessionStore();
			const artifactStore = new InMemoryArtifactStore();
			const ledger = new InMemoryLedger();
			const makeRuntime = () =>
				createAgentRuntime({
					...buildRuntimeConfig("compaction-constraints", sessionStore, {
						expertRole: "director",
					}),
					artifactStore,
					ledger,
				});

			const prompts = [
				"Edit this video",
				"Keep the original audio unchanged",
				"Keep captions centered at the bottom",
				"Use short transitions",
				"Finalize the timeline polish",
			];
			let compactionEvents = 0;
			for (const prompt of prompts) {
				const events = await collectEvents(makeRuntime().run(prompt));
				expect(events.at(-1)?.type).toBe("run_completed");
				compactionEvents += events.filter(
					(event) => event.type === "compaction_completed",
				).length;
			}

			expect(compactionEvents).toBeGreaterThanOrEqual(2);
			const serializedProjection = JSON.stringify(latestMessages);
			expect(serializedProjection).toContain("Edit this video");
			expect(serializedProjection).toContain(
				"Keep the original audio unchanged",
			);
			expect(serializedProjection).toContain(
				"Keep captions centered at the bottom",
			);
			expect(serializedProjection).toContain("Use short transitions");
			expect(serializedProjection).toContain("Finalize the timeline polish");
		} finally {
			dispose();
		}
	});

	test("resuming a previously context_overflow-interrupted session heals cleanly under the new runtime", async () => {
		const baseUrl = "http://context-heal-repro.invalid/v1";
		useAISettingsStore.setState({
			llmProvider: "custom",
			llmBaseUrl: baseUrl,
			llmApiKey: "test-key",
			llmModel: "unknown-32k-model",
			roleOverrides: {},
		});

		const dispose = registerLLMBackendFor(
			(config: AgentLLMConfig) => config.baseUrl === baseUrl,
			{
				type: "context-heal-test",
				async *streamChat(): AsyncGenerator<StreamChunk> {
					yield { type: "content_delta", delta: "recovered reply" };
					yield { type: "done" };
				},
			},
		);

		try {
			const sessionStore = new InMemorySessionStore();
			const artifactStore = new InMemoryArtifactStore();
			const ledger = new InMemoryLedger();

			// Step 1: Reproduce the legacy failure mode (all 18 full skill layers,
			// no summarizeContext, no filterTools, oversized timeline) hitting
			// "Prepared context uses ... tokens; input budget is 30720".
			const baseTools = assembleAgentTools();
			await registerPublicPluginSkills();
			const allTools = [
				...new Map(
					[...baseTools, ...SkillRegistry.getAllTools()].map((tool) => [
						tool.name,
						asDurableTool(tool),
					]),
				).values(),
			];
			const legacyRuntime = createAgentRuntime({
				sessionId: "heal-session",
				sessionStore,
				artifactStore,
				ledger,
				llmConfig: {
					baseUrl,
					apiKey: "test-key",
					model: "unknown-32k-model",
					provider: "custom",
				},
				expertRoleId: "director",
				tools: allTools,
				customLayers: SkillRegistry.getAllPromptLayers(),
				hooks: {
					buildDynamicContext: () => "timeline line\n".repeat(3500),
				},
			});

			const brokenEvents = await collectEvents(
				legacyRuntime.run("帮我分析时间线"),
			);
			const overflowError = brokenEvents.find(
				(event) => event.type === "error",
			);
			expect(overflowError).toBeDefined();
			expect(
				(overflowError?.payload as { message?: string } | undefined)?.message,
			).toContain("input budget is 30720");
			const interrupted = brokenEvents.at(-1);
			expect(interrupted?.type).toBe("run_interrupted");
			if (!interrupted) throw new Error("expected interrupted event");

			// Step 2: Resume the exact same durable session with buildRuntimeConfig
			// (bounded timeline, compact skill catalog, summarizeContext, filterTools).
			const healedConfig = buildRuntimeConfig("heal-session", sessionStore, {
				expertRole: "director",
			});
			await registerPublicPluginSkills();
			const healedRuntime = createAgentRuntime({
				...healedConfig,
				tools: allTools,
				customLayers: buildCompactSkillCatalogLayer(SkillRegistry.getAll()),
				artifactStore,
				ledger,
			});

			const resumedEvents = await collectEvents(
				healedRuntime.resume(interrupted.runId),
			);
			expect(resumedEvents.at(-1)?.type).toBe("run_completed");
			expect(resumedEvents.some((event) => event.type === "error")).toBe(false);
		} finally {
			dispose();
		}
	});
});
