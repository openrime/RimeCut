import { afterEach, expect, spyOn, test } from "bun:test";
import type {
	HeadlessSession,
	ProjectDocument,
	ProjectTransactionOutcome,
} from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import {
	executeProjectTransactionJson,
	reapplyProjectDocumentDeltaJson,
} from "rimecut-wasm";
import { EditorCore } from "@/core";
import { CommandManager } from "@/core/managers/commands";
import {
	createHeadlessProjectAdapter,
	type HeadlessProjectAdapter,
} from "@/core/managers/headless-project-adapter";
import { useAgentStore } from "@/stores/agent-store";
import type { TAgentHistory } from "@/lib/project/types";

const history: TAgentHistory = {
	expertRole: "general",
	messages: [
		{ id: "user-1", role: "user", content: "Do the edit", createdAt: 1 },
		{
			id: "assistant-1",
			role: "assistant",
			content: "Done",
			toolResults: [
				{
					name: "update-elements",
					success: true,
					message: "Updated one clip",
					undoable: true,
				},
			],
			commandCheckpoint: 12,
			createdAt: 2,
		},
	],
};

const seed: ProjectDocument = {
	projectId: "undo-turn",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "seed",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "test", appVersion: "0" },
	},
	providers: {},
	media: [],
	scenes: [],
	timeline: {
		durationMicroseconds: 1,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48000,
		channels: 2,
	},
};

const emptySelection = {
	selectedElements: [],
	selectedKeyframes: [],
	keyframeSelectionAnchor: null,
	selectedMaskPoints: null,
	selectedTransition: null,
};

let restoreGetInstance: (() => void) | undefined;

afterEach(() => {
	restoreGetInstance?.();
	restoreGetInstance = undefined;
	useAgentStore.setState({ messages: [], expertRole: "general" });
});

interface TurnHarness {
	readonly session: HeadlessSession;
	readonly adapter: HeadlessProjectAdapter;
	readonly editor: EditorCore;
	readonly command: CommandManager;
	useAdapter(next: HeadlessProjectAdapter): void;
}

async function createTurnHistory(): Promise<TurnHarness> {
	const session = await createInMemoryEngine({
		projectTransactionExecutor: async (document, payload) =>
			JSON.parse(
				executeProjectTransactionJson(
					JSON.stringify(document),
					JSON.stringify(payload),
				),
			) as ProjectTransactionOutcome,
		projectTransactionHistoryExecutor: async (document, delta, direction) =>
			JSON.parse(
				reapplyProjectDocumentDeltaJson(
					JSON.stringify(document),
					JSON.stringify(delta),
					direction,
				),
			) as ProjectTransactionOutcome,
	}).openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	let currentAdapter: HeadlessProjectAdapter = adapter;
	const editor = {
		scenes: {
			getHeadlessAdapter: () => currentAdapter,
			getActiveSceneOrNull: () => null,
		},
		project: { getActiveOrNull: () => ({ metadata: { id: seed.projectId } }) },
		selection: {
			getSnapshot: () => structuredClone(emptySelection),
			restoreSnapshot: () => {},
		},
	} as unknown as EditorCore;
	const command = new CommandManager(editor);
	Object.assign(editor, { command });
	const getInstanceSpy = spyOn(EditorCore, "getInstance").mockReturnValue(
		editor,
	);
	restoreGetInstance = () => getInstanceSpy.mockRestore();
	return {
		session,
		adapter,
		editor,
		command,
		useAdapter(next: HeadlessProjectAdapter) {
			currentAdapter = next;
		},
	};
}

async function applyTitle(harness: TurnHarness, title: string): Promise<void> {
	const result = await harness.adapter.executeProjectTransaction({
		payloadVersion: 1,
		history: "record",
		operations: [{ op: "project.update-metadata", updates: { title } }],
	});
	if (result.status !== "applied")
		throw new Error(
			`project transaction failed: ${result.status} ${JSON.stringify(result)}`,
		);
	harness.command.pushProjectTransaction(result, {
		previousSelection: structuredClone(emptySelection),
		selectionOverride: structuredClone(emptySelection),
	});
}

function seedTurnMessages(checkpoint: number): TAgentHistory["messages"] {
	return [
		{
			id: "assistant-0",
			role: "assistant",
			content: "Earlier answer",
			createdAt: 0,
		},
		{ id: "user-1", role: "user", content: "Do the edit", createdAt: 1 },
		{
			id: "assistant-1",
			role: "assistant",
			content: "Done",
			toolResults: [
				{
					name: "update-elements",
					success: true,
					message: "Updated the project",
					undoable: true,
				},
			],
			commandCheckpoint: checkpoint,
			createdAt: 2,
		},
	];
}

test("restored agent history keeps chat and tool results without an executable checkpoint", async () => {
	useAgentStore.getState().restoreHistory(history);

	const restored = useAgentStore.getState().messages;
	expect(
		restored.map(({ id, role, content }) => ({ id, role, content })),
	).toEqual([
		{ id: "user-1", role: "user", content: "Do the edit" },
		{ id: "assistant-1", role: "assistant", content: "Done" },
	]);
	expect(restored[1]?.toolResults).toEqual(history.messages[1]?.toolResults);
	expect(restored[1]?.commandCheckpoint).toBeUndefined();

	await useAgentStore.getState().undoTurn("assistant-1", "user-1");
	expect(useAgentStore.getState().messages).toEqual(restored);
});

test("undoTurn rolls the AI turn back to its checkpoint and keeps prior manual history", async () => {
	const harness = await createTurnHistory();
	await applyTitle(harness, "manual");
	const checkpoint = harness.command.historyLength;
	expect(checkpoint).toBe(1);
	await applyTitle(harness, "ai-one");
	await applyTitle(harness, "ai-two");
	expect(harness.command.historyLength).toBe(3);
	useAgentStore.setState({ messages: seedTurnMessages(checkpoint) });

	await useAgentStore.getState().undoTurn("assistant-1", "user-1");

	expect((await harness.session.snapshot()).metadata.title).toBe("manual");
	expect(harness.command.historyLength).toBe(1);
	expect(harness.command.canUndo()).toBe(true);
	expect(harness.command.canRedo()).toBe(false);
	expect(
		useAgentStore.getState().messages.map((message) => message.id),
	).toEqual(["assistant-0"]);

	// The cleared redo stack must not replay the discarded AI edits.
	await harness.command.redo();
	expect((await harness.session.snapshot()).metadata.title).toBe("manual");

	// The manual edit that predates the turn is still undoable.
	await harness.command.undo();
	expect((await harness.session.snapshot()).metadata.title).toBe("seed");
	await harness.session.dispose();
});

test("undoTurn keeps messages when the editor history cannot advance", async () => {
	const harness = await createTurnHistory();
	await applyTitle(harness, "manual");
	const checkpoint = harness.command.historyLength;
	await applyTitle(harness, "ai-one");
	useAgentStore.setState({ messages: seedTurnMessages(checkpoint) });
	const before = useAgentStore.getState().messages;

	// A different history owner makes the recorded entry ineligible.
	const otherSession = await createInMemoryEngine().openSession({
		document: { ...seed, projectId: "other-project" },
	});
	harness.useAdapter(createHeadlessProjectAdapter(otherSession));

	await useAgentStore.getState().undoTurn("assistant-1", "user-1");

	expect(useAgentStore.getState().messages).toEqual(before);
	expect(harness.command.historyLength).toBe(2);
	expect(harness.command.canUndo()).toBe(true);
	expect((await harness.session.snapshot()).metadata.title).toBe("ai-one");
	await otherSession.dispose();
	await harness.session.dispose();
});

test("undoTurn keeps messages when an undo step fails", async () => {
	const harness = await createTurnHistory();
	await applyTitle(harness, "manual");
	const checkpoint = harness.command.historyLength;
	await applyTitle(harness, "ai-one");
	useAgentStore.setState({ messages: seedTurnMessages(checkpoint) });
	const before = useAgentStore.getState().messages;

	await harness.session.dispose();
	await useAgentStore.getState().undoTurn("assistant-1", "user-1");

	expect(useAgentStore.getState().messages).toEqual(before);
	expect(harness.command.historyLength).toBe(2);
	expect(harness.command.canUndo()).toBe(true);
});
