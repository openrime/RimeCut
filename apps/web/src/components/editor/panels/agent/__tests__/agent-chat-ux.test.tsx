import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
	CRITICAL_NAMESPACES,
	FALLBACK_CHAIN,
	I18nProvider,
	loadLocaleWithFallback,
	type Locale,
} from "@/lib/i18n";
import { AgentChat } from "../agent-chat";
import { AgentHeader } from "../agent-header";
import { AgentInput } from "../agent-input";
import { AgentMessageBubble } from "../agent-message";
import { AgentSettings } from "../agent-settings";
import {
	buildRuntimeConfig,
	DEFAULT_AGENT_MAX_ITERATIONS,
} from "@/lib/ai/agent-runtime";
import { createAgentRuntime, InMemorySessionStore } from "rimeagent";
import { useAgentStore } from "@/stores/agent-store";
import { useAISettingsStore } from "@/stores/ai-settings-store";
import {
	extractThinkingPreview,
	groupTurnsForView,
	resolveTurnOutcome,
} from "../agent-turn-view";

async function renderWithLocale(locale: Locale, node: React.ReactNode) {
	const bundles = await loadLocaleWithFallback(
		locale,
		CRITICAL_NAMESPACES,
		FALLBACK_CHAIN[locale],
	);
	const savedAgentInitial = { ...useAgentStore.getInitialState() };
	const savedAIInitial = { ...useAISettingsStore.getInitialState() };
	Object.assign(useAgentStore.getInitialState(), useAgentStore.getState());
	Object.assign(
		useAISettingsStore.getInitialState(),
		useAISettingsStore.getState(),
	);
	try {
		return renderToStaticMarkup(
			<I18nProvider initialLocale={locale} initialBundles={bundles}>
				{node}
			</I18nProvider>,
		);
	} finally {
		Object.assign(useAgentStore.getInitialState(), savedAgentInitial);
		Object.assign(useAISettingsStore.getInitialState(), savedAIInitial);
	}
}

const initialAgentState = useAgentStore.getState();
const initialAISettings = useAISettingsStore.getState();

afterEach(() => {
	useAgentStore.setState({
		...initialAgentState,
		messages: [],
		status: "idle",
		streamingContent: "",
		pendingApproval: null,
		unfinishedRunId: null,
		interruptedCause: null,
		turnOutcomes: {},
		activeProgress: null,
		recoveryError: null,
	});
	useAISettingsStore.setState(initialAISettings);
});

describe("Agent chat panel UX (Issue #199)", () => {
	test("uses an unbounded safe-integer iteration budget for long-horizon coding-agent-style sessions", () => {
		expect(DEFAULT_AGENT_MAX_ITERATIONS).toBe(Number.MAX_SAFE_INTEGER);
		expect(Number.isSafeInteger(DEFAULT_AGENT_MAX_ITERATIONS)).toBe(true);
		const config = buildRuntimeConfig(
			"session-unbounded",
			new InMemorySessionStore(),
			{ expertRole: "director" },
		);
		expect(config.maxIterations).toBe(Number.MAX_SAFE_INTEGER);
		expect(() => createAgentRuntime(config)).not.toThrow();
	});

	test("exposes optional Context Window configuration across default and per-role AgentSettings", async () => {
		// Default Auto resolves gpt-4.1 -> 128K
		const defaultHtml = await renderWithLocale("zh-CN", <AgentSettings />);
		expect(defaultHtml).toContain("上下文窗口大小");
		expect(defaultHtml).toContain("自动（默认 128K）");

		// Explicit 1M preset overrides model heuristic (even on custom/local models)
		useAISettingsStore.getState().setLLMConfig({
			provider: "custom",
			model: "my-private-1m-model",
			contextLength: 1_000_000,
		});
		expect(
			useAISettingsStore.getState().getConfigForRole("director").contextLength,
		).toBe(1_000_000);
		const preset1mConfig = buildRuntimeConfig(
			"session-1m",
			new InMemorySessionStore(),
			{ expertRole: "director" },
		);
		expect(preset1mConfig.llmConfig.contextLength).toBe(1_000_000);
		const preset1mHtml = await renderWithLocale("zh-CN", <AgentSettings />);
		expect(preset1mHtml).toContain("1M (1,000,000)");

		// Non-preset custom token count renders custom numeric input
		useAISettingsStore.getState().setLLMConfig({ contextLength: 400_000 });
		const customHtml = await renderWithLocale("zh-CN", <AgentSettings />);
		expect(customHtml).toContain("自定义…");
		expect(customHtml).toContain('value="400000"');

		// Per-role override carries independent contextLength and resets cleanly to Auto
		useAISettingsStore.getState().toggleRoleOverride("editing", true);
		useAISettingsStore
			.getState()
			.setRoleOverrideConfig("editing", { contextLength: 200_000 });
		expect(
			useAISettingsStore.getState().getConfigForRole("editing").contextLength,
		).toBe(200_000);
		const switched = preset1mConfig.hooks?.onRoleSwitch?.("editing");
		expect(switched?.contextLength).toBe(200_000);

		useAISettingsStore.getState().setLLMConfig({ contextLength: undefined });
		expect(
			useAISettingsStore.getState().getConfigForRole("director").contextLength,
		).toBeUndefined();
	});

	test("distinguishes active thinking preview from settled thought-process header", async () => {
		expect(
			extractThinkingPreview(
				"**Checking timeline**\n\n### **Setting Little Planet mode**",
			),
		).toBe("Setting Little Planet mode");

		const activeHtml = await renderWithLocale(
			"zh-CN",
			<AgentMessageBubble
				isStreaming
				message={{
					id: "m-stream",
					role: "assistant",
					content: "<think>**Setting Little Planet mode**",
					createdAt: 1,
				}}
			/>,
		);
		expect(activeHtml).toContain("思考中…");
		expect(activeHtml).toContain("Setting Little Planet mode");

		const settledHtml = await renderWithLocale(
			"zh-CN",
			<AgentMessageBubble
				message={{
					id: "m-done",
					role: "assistant",
					content:
						"<think>Checking projection</think><think>**Setting Little Planet mode**</think>片段已裁成 15 秒。",
					createdAt: 2,
				}}
			/>,
		);
		expect(settledHtml).toContain("已思考");
		expect(settledHtml).not.toContain("思考中");
		expect(settledHtml).toContain("片段已裁成 15 秒。");
		// Collapsed finished bubble must never leak thought headings into visible text.
		expect(settledHtml).not.toContain("Setting Little Planet mode");
	});

	test("aggregates consecutive tool-only steps and renders clear completion + edit counts", async () => {
		const messages = [
			{
				id: "u1",
				role: "user" as const,
				content: "帮我剪辑一段15秒的小星球特效",
				createdAt: 1,
			},
			{
				id: "a1",
				role: "assistant" as const,
				content: "我会把当前全景素材剪成 15 秒。",
				toolCalls: [
					{
						id: "tc-role",
						type: "function" as const,
						function: {
							name: "switch_expert_role",
							arguments: '{"role":"editing"}',
						},
					},
				],
				createdAt: 2,
			},
			{
				id: "a2",
				role: "assistant" as const,
				content: "",
				commandCheckpoint: 0,
				toolCalls: [
					{
						id: "tc-1",
						type: "function" as const,
						function: { name: "get_timeline", arguments: "{}" },
					},
				],
				toolResults: [
					{
						name: "get_timeline",
						success: true,
						message: "1 clip",
						undoable: false,
					},
				],
				createdAt: 3,
			},
			{
				id: "a3",
				role: "assistant" as const,
				content: "",
				commandCheckpoint: 0,
				toolCalls: [
					{
						id: "tc-2",
						type: "function" as const,
						function: { name: "trim_element", arguments: "{}" },
					},
					{
						id: "tc-3",
						type: "function" as const,
						function: { name: "batch_keyframes", arguments: "{}" },
					},
				],
				toolResults: [
					{
						name: "trim_element",
						success: true,
						message: "trimmed to 15s",
						undoable: true,
					},
					{
						name: "batch_keyframes",
						success: true,
						message: "added 6 keyframes",
						undoable: true,
					},
				],
				createdAt: 4,
			},
			{
				id: "a4",
				role: "assistant" as const,
				content: "完成了，15 秒小星球特效已做好。",
				createdAt: 5,
			},
		];

		const turns = groupTurnsForView(messages, false);
		expect(turns).toHaveLength(1);
		expect(turns[0]?.editCount).toBe(2);
		const toolGroups = turns[0]?.items.filter((i) => i.kind === "tool_group");
		expect(toolGroups).toHaveLength(1);
		if (toolGroups?.[0]?.kind === "tool_group") {
			expect(toolGroups[0].steps).toHaveLength(3);
		}

		useAgentStore.setState({
			messages,
			status: "idle",
			turnOutcomes: { u1: { kind: "completed", iterations: 4 } },
		});
		const html = await renderWithLocale("zh-CN", <AgentChat />);
		expect(html).toContain("剪辑顾问");
		expect(html).toContain("已执行 3 步操作");
		expect(html).toContain("2 项修改");
		expect(html).toContain("已完成 · 已应用 2 项修改");
		expect(html).toContain("撤销");
	});

	test("renders explicit inline recovery cards for manual stop, provider interruption, and step-limit pause", async () => {
		const messages = [
			{
				id: "u1",
				role: "user" as const,
				content: "帮我剪辑一段15秒的小星球特效",
				createdAt: 1,
			},
			{
				id: "a1",
				role: "assistant" as const,
				content: "正在检查素材……",
				createdAt: 2,
			},
		];

		// 1. User manually stopped the run
		useAgentStore.setState({
			messages,
			status: "idle",
			unfinishedRunId: "run-stop",
			interruptedCause: "cancelled",
			turnOutcomes: {
				u1: { kind: "interrupted", cause: "cancelled" },
			},
		});
		const stoppedHtml = await renderWithLocale("zh-CN", <AgentChat />);
		expect(stoppedHtml).toContain("已手动停止");
		expect(stoppedHtml).toContain("任务已停止");
		expect(stoppedHtml).toContain("继续运行");
		expect(stoppedHtml).toContain("放弃并开新会话");
		expect(stoppedHtml).not.toContain("已完成");

		// 2. Provider connection dropped mid-run
		useAgentStore.setState({
			messages,
			status: "idle",
			unfinishedRunId: "run-net",
			interruptedCause: "provider",
			turnOutcomes: {
				u1: { kind: "interrupted", cause: "provider" },
			},
		});
		const providerHtml = await renderWithLocale("zh-CN", <AgentChat />);
		expect(providerHtml).toContain("任务已中断 — 模型连接异常");
		expect(providerHtml).toContain("继续运行");

		// 3. Single-turn max_iterations limit reached
		useAgentStore.setState({
			messages,
			status: "idle",
			unfinishedRunId: null,
			interruptedCause: null,
			turnOutcomes: {
				u1: { kind: "max_iterations", iterations: 25 },
			},
		});
		const stepLimitHtml = await renderWithLocale("zh-CN", <AgentChat />);
		expect(stepLimitHtml).toContain("未完成 · 已达步数上限");
		expect(stepLimitHtml).toContain("任务暂停 — 已达单轮步数上限");
		expect(stepLimitHtml).toContain("继续完成");
		expect(stepLimitHtml).not.toContain("已完成");
	});

	test("renders live tool execution progress and protects pending approval from accidental stop", async () => {
		useAISettingsStore.setState({ llmApiKey: "sk-test-key" });
		useAgentStore.setState({
			messages: [
				{ id: "u1", role: "user", content: "裁剪到15秒", createdAt: 1 },
			],
			status: "thinking",
			activeProgress: {
				phase: "executing_tools",
				iteration: 3,
				activeTools: ["trim_element"],
			},
		});

		const runningChatHtml = await renderWithLocale("zh-CN", <AgentChat />);
		expect(runningChatHtml).toContain("正在执行：trim_element…");
		expect(runningChatHtml).toContain("第 3 步");

		const runningHeaderHtml = await renderWithLocale(
			"zh-CN",
			<AgentHeader isSettingsOpen={false} onToggleSettings={() => {}} />,
		);
		expect(runningHeaderHtml).toContain("正在执行：trim_element…");

		const runningInputHtml = await renderWithLocale("zh-CN", <AgentInput />);
		expect(runningInputHtml).toContain("AI 正在处理中，点击右侧按钮可停止…");
		expect(runningInputHtml).toContain('aria-label="停止"');

		// While awaiting approval, Stop must NOT appear in AgentInput.
		useAgentStore.setState({
			status: "idle",
			activeProgress: null,
			pendingApproval: { runId: "run-app", toolCallId: "tc-app" },
		});
		const approvalInputHtml = await renderWithLocale("zh-CN", <AgentInput />);
		expect(approvalInputHtml).toContain("请先在上方批准或拒绝待确认操作…");
		expect(approvalInputHtml).not.toContain('aria-label="停止"');
		expect(approvalInputHtml).toContain('aria-label="发送"');

		// Unanswered turn without recorded outcome does not claim completion.
		const unanswered = groupTurnsForView(
			[{ id: "u-only", role: "user", content: "hi", createdAt: 1 }],
			false,
		);
		const firstUnanswered = unanswered[0];
		expect(firstUnanswered).toBeDefined();
		if (firstUnanswered) {
			expect(
				resolveTurnOutcome({
					turn: firstUnanswered,
					isLastTurn: true,
					unfinishedRunId: null,
					interruptedCause: null,
				}).kind,
			).toBe("interrupted");
		}
	});

	test("marks unexecuted approval-gated and cancelled tool calls as non-succeeded and counts only confirmed results", async () => {
		// 1. Approval-required tool paused at run_awaiting_approval (status = idle)
		const approvalMessages = [
			{ id: "u-app", role: "user" as const, content: "导出视频", createdAt: 1 },
			{
				id: "a-app",
				role: "assistant" as const,
				content: "",
				toolCalls: [
					{
						id: "call-export",
						type: "function" as const,
						function: { name: "start_export", arguments: "{}" },
					},
					{
						id: "call-after",
						type: "function" as const,
						function: { name: "get_host_task", arguments: "{}" },
					},
				],
				createdAt: 2,
			},
		];
		const approvalTurns = groupTurnsForView(approvalMessages, {
			isRunning: false,
			pendingApprovalToolCallId: "call-export",
			isInterrupted: false,
		});
		const approvalGroup = approvalTurns[0]?.items.find(
			(i) => i.kind === "tool_group",
		);
		expect(approvalGroup?.kind).toBe("tool_group");
		if (approvalGroup?.kind === "tool_group") {
			expect(approvalGroup.steps.map((s) => s.status)).toEqual([
				"awaiting_approval",
				"pending",
			]);
		}

		useAgentStore.setState({
			messages: approvalMessages,
			status: "idle",
			pendingApproval: { runId: "run-app", toolCallId: "call-export" },
		});
		const approvalHtml = await renderWithLocale("zh-CN", <AgentChat />);
		expect(approvalHtml).toContain("等待审批：start_export");
		expect(approvalHtml).not.toContain("已执行");

		// 2. Cancelled mid-batch: call-1 succeeded, call-2 never executed
		const cancelledMessages = [
			{
				id: "u-cancel",
				role: "user" as const,
				content: "裁剪并添加字幕",
				createdAt: 1,
			},
			{
				id: "a-cancel",
				role: "assistant" as const,
				content: "",
				toolCalls: [
					{
						id: "call-1",
						type: "function" as const,
						function: { name: "trim_element", arguments: "{}" },
					},
					{
						id: "call-2",
						type: "function" as const,
						function: { name: "add_text", arguments: "{}" },
					},
				],
				toolResults: [
					{
						toolCallId: "call-1",
						name: "trim_element",
						success: true,
						message: "trimmed",
						undoable: true,
					},
				],
				createdAt: 2,
			},
		];
		const cancelledTurns = groupTurnsForView(cancelledMessages, {
			isRunning: false,
			isInterrupted: true,
		});
		const cancelledGroup = cancelledTurns[0]?.items.find(
			(i) => i.kind === "tool_group",
		);
		if (cancelledGroup?.kind === "tool_group") {
			expect(cancelledGroup.steps).toMatchObject([
				{ id: "call-1", status: "succeeded" },
				{ id: "call-2", status: "interrupted" },
			]);
		}

		useAgentStore.setState({
			messages: cancelledMessages,
			status: "idle",
			pendingApproval: null,
			unfinishedRunId: "run-cancel",
			interruptedCause: "cancelled",
			turnOutcomes: {
				"u-cancel": { kind: "interrupted", cause: "cancelled" },
			},
		});
		const cancelledHtml = await renderWithLocale("zh-CN", <AgentChat />);
		// Only 1 confirmed result is counted as executed; unexecuted call-2 is flagged separately.
		expect(cancelledHtml).toContain("已执行 1 步操作");
		expect(cancelledHtml).not.toContain("已执行 2 步操作");
		expect(cancelledHtml).toContain("1 步未执行");

		// 3. Cancelled before ANY queued tool call executed
		useAgentStore.setState({
			messages: [
				{ id: "u-zero", role: "user", content: "裁剪", createdAt: 1 },
				{
					id: "a-zero",
					role: "assistant",
					content: "",
					toolCalls: [
						{
							id: "call-unrun",
							type: "function",
							function: { name: "trim_element", arguments: "{}" },
						},
					],
					createdAt: 2,
				},
			],
			status: "idle",
			pendingApproval: null,
			unfinishedRunId: "run-zero",
			interruptedCause: "cancelled",
			turnOutcomes: {
				"u-zero": { kind: "interrupted", cause: "cancelled" },
			},
		});
		const zeroExecutedHtml = await renderWithLocale("zh-CN", <AgentChat />);
		expect(zeroExecutedHtml).toContain("1 步操作未执行");
		expect(zeroExecutedHtml).not.toContain("已执行 1 步操作");
	});

	test("matches out-of-order parallel tool results strictly by toolCallId without cross-consuming results", () => {
		const parallelMessages = [
			{ id: "u-par", role: "user" as const, content: "检查项目", createdAt: 1 },
			{
				id: "a-par",
				role: "assistant" as const,
				content: "",
				toolCalls: [
					{
						id: "call-role",
						type: "function" as const,
						function: {
							name: "switch_expert_role",
							arguments: '{"role":"editing"}',
						},
					},
					{
						id: "call-a",
						type: "function" as const,
						function: { name: "get_timeline", arguments: "{}" },
					},
					{
						id: "call-b",
						type: "function" as const,
						function: { name: "list_media", arguments: "{}" },
					},
					{
						id: "call-dup-1",
						type: "function" as const,
						function: {
							name: "get_element_properties",
							arguments: '{"id":"clip-1"}',
						},
					},
					{
						id: "call-dup-2",
						type: "function" as const,
						function: {
							name: "get_element_properties",
							arguments: '{"id":"clip-2"}',
						},
					},
				],
				// Out-of-order: call-b and call-dup-2 finished first, plus a role-switch summary.
				toolResults: [
					{
						toolCallId: "call-role",
						name: "switch_expert_role",
						success: true,
						message: "Switched to editing",
						undoable: false,
					},
					{
						toolCallId: "call-b",
						name: "list_media",
						success: false,
						message: "media catalog busy",
						undoable: false,
					},
					{
						toolCallId: "call-dup-2",
						name: "get_element_properties",
						success: true,
						message: "clip-2 props",
						undoable: false,
					},
				],
				createdAt: 2,
			},
		];

		const turns = groupTurnsForView(parallelMessages, { isRunning: true });
		const group = turns[0]?.items.find((i) => i.kind === "tool_group");
		expect(group?.kind).toBe("tool_group");
		if (group?.kind === "tool_group") {
			expect(group.steps).toEqual([
				{
					id: "call-a",
					name: "get_timeline",
					status: "running",
					undoable: false,
				},
				{
					id: "call-b",
					name: "list_media",
					status: "failed",
					message: "media catalog busy",
					undoable: false,
				},
				{
					id: "call-dup-1",
					name: "get_element_properties",
					status: "running",
					undoable: false,
				},
				{
					id: "call-dup-2",
					name: "get_element_properties",
					status: "succeeded",
					message: "clip-2 props",
					undoable: false,
				},
			]);
		}
	});
});
