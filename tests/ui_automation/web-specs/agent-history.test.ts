import { resolve } from "node:path";

import { clearAppState, clickTestId, openNewProject } from "../helpers/editor";

const EDITOR_TIMEOUT = 30_000;
const AGENT_PANEL = '[data-testid="desktop-agent-panel"]';
/** Manual text inserted from the assets library before any agent turn. */
const MANUAL_TEXT = "Default text";

const screenshotPath = resolve(
	process.env.RIMECUT_E2E_RESULTS ?? "e2e-results",
	"agent-history-undo.png",
);
const turnUndoScreenshotPath = resolve(
	process.env.RIMECUT_E2E_RESULTS ?? "e2e-results",
	"agent-history-turn-undo.png",
);

/**
 * Read-only projection of the saved project record. IndexedDB is the durable
 * document (scenes/agentHistory); the in-memory command stacks are not.
 */
type PersistedAgentState = {
	textContents: string[];
	toolCallNames: string[];
	hasAssistantCheckpoint: boolean;
	hasCommandHistory: boolean;
};

/** Locale + non-empty test key, applied before any editor route is entered. */
async function seedLocaleAndAISettings(): Promise<void> {
	await browser.execute(() => {
		localStorage.setItem(
			"rimecut-locale",
			JSON.stringify({ state: { locale: "en" }, version: 0 }),
		);
		// biome-ignore lint/suspicious/noDocumentCookie: Keep the locale cookie aligned with the SSR route.
		document.cookie = "rimecut-locale=en; path=/; SameSite=Lax";
		// The composer is disabled without a key; the only endpoint ever
		// contacted is the mocked same-origin proxy, so no real credential is used.
		localStorage.setItem(
			"ai-settings",
			JSON.stringify({
				state: {
					llmProvider: "openai",
					llmBaseUrl: "https://api.openai.com/v1",
					llmApiKey: "e2e-test-key",
					llmModel: "gpt-4.1",
					roleOverrides: {},
				},
				version: 0,
			}),
		);
	});
}

/**
 * Replace `window.fetch` after the document has loaded so only the model
 * response is faked: `/api/ai/chat` streams OpenAI SSE (first request asks the
 * host to run `add_text`, the follow-up request returns plain text), every
 * other request passes through untouched. No manager state or history is
 * written here — the real runtime executes the real tool through the UI.
 */
async function installChatMock(content: string): Promise<void> {
	await browser.execute((text: string) => {
		type MockWindow = typeof window & {
			__agentChatMock?: { restore: () => void; calls: () => number };
		};
		const scope = window as MockWindow;
		scope.__agentChatMock?.restore();
		const original = window.fetch;
		let calls = 0;
		const sse = (chunks: unknown[]) =>
			new Response(
				`${chunks
					.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
					.join("")}data: [DONE]\n\n`,
				{ status: 200, headers: { "Content-Type": "text/event-stream" } },
			);
		const chunk = (
			delta: Record<string, unknown>,
			finish: string | null = null,
		) => ({
			id: "chatcmpl-e2e",
			object: "chat.completion.chunk",
			created: 1_700_000_000_000,
			model: "gpt-4.1",
			choices: [{ index: 0, delta, finish_reason: finish }],
		});
		window.fetch = (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (!url.includes("/api/ai/chat")) return original(input, init);
			calls += 1;
			const body = init?.body
				? (JSON.parse(String(init.body)) as { messages?: { role?: string }[] })
				: {};
			const messages = body.messages ?? [];
			// The first request ends with the user prompt; the tool-loop
			// follow-up ends with the host tool result. Anything else (or a
			// runaway loop) is answered with final text so the turn terminates.
			const wantsFinal = messages.at(-1)?.role !== "user" || calls > 4;
			if (wantsFinal) {
				return Promise.resolve(
					sse([chunk({ role: "assistant", content: text }), chunk({}, "stop")]),
				);
			}
			return Promise.resolve(
				sse([
					chunk({ role: "assistant", content: "" }),
					chunk({
						tool_calls: [
							{
								index: 0,
								id: `call_e2e_${text.replaceAll(" ", "_")}_${calls}`,
								type: "function",
								function: {
									name: "add_text",
									arguments: JSON.stringify({
										content: text,
										startTime: 0,
										duration: 2,
									}),
								},
							},
						],
					}),
					chunk({}, "tool_calls"),
				]),
			);
		};
		scope.__agentChatMock = {
			restore: () => {
				window.fetch = original;
			},
			calls: () => calls,
		};
	}, content);
}

async function restoreChatMock(): Promise<void> {
	await browser.execute(() => {
		const scope = window as typeof window & {
			__agentChatMock?: { restore: () => void };
		};
		scope.__agentChatMock?.restore();
		delete scope.__agentChatMock;
	});
}

async function readPersistedAgentState(): Promise<PersistedAgentState | null> {
	return browser.executeAsync(
		(done: (state: PersistedAgentState | null) => void) => {
			const projectId = decodeURIComponent(
				location.pathname.split("/").pop() ?? "",
			);
			const missing = () => done(null);
			const request = indexedDB.open("video-editor-projects");
			request.onerror = missing;
			request.onsuccess = () => {
				const db = request.result;
				if (!db.objectStoreNames.contains("projects")) {
					db.close();
					missing();
					return;
				}
				const get = db
					.transaction("projects", "readonly")
					.objectStore("projects")
					.get(projectId);
				get.onerror = () => {
					db.close();
					missing();
				};
				get.onsuccess = () => {
					const result: unknown = get.result;
					db.close();
					if (!result || typeof result !== "object") {
						missing();
						return;
					}
					const record = result as Record<string, unknown>;
					const elements: Record<string, unknown>[] = [];
					const visit = (value: unknown) => {
						if (Array.isArray(value)) {
							value.forEach(visit);
							return;
						}
						if (!value || typeof value !== "object") return;
						const entry = value as Record<string, unknown>;
						if (
							typeof entry.id === "string" &&
							typeof entry.type === "string" &&
							typeof entry.startTime === "number" &&
							typeof entry.params === "object"
						) {
							elements.push(entry);
						}
						Object.values(entry).forEach(visit);
					};
					visit(record);
					const history = record.agentHistory;
					const rawMessages =
						history && typeof history === "object" && "messages" in history
							? history.messages
							: undefined;
					const messageEntries: unknown[] = Array.isArray(rawMessages)
						? rawMessages
						: [];
					const messages = messageEntries.filter(
						(entry): entry is Record<string, unknown> =>
							Boolean(entry) && typeof entry === "object",
					);
					done({
						textContents: elements
							.filter((element) => element.type === "text")
							.map((element) => {
								const params = element.params;
								if (!params || typeof params !== "object") return null;
								const content = "content" in params ? params.content : null;
								return typeof content === "string" ? content : null;
							})
							.filter(
								(content): content is string => typeof content === "string",
							),
						toolCallNames: messages.flatMap((message) => {
							const calls = message.toolCalls;
							if (!Array.isArray(calls)) return [];
							return calls.map((call: unknown) => {
								if (!call || typeof call !== "object" || !("function" in call))
									return "";
								const fn = call.function;
								if (!fn || typeof fn !== "object" || !("name" in fn)) return "";
								return String(fn.name ?? "");
							});
						}),
						hasAssistantCheckpoint: messages.some(
							(message) =>
								message.role === "assistant" &&
								typeof message.commandCheckpoint === "number",
						),
						hasCommandHistory: record.commandHistory !== undefined,
					});
				};
			};
		},
	);
}

/** Wait helper that preserves DOM diagnostics when the condition never lands. */
async function waitFor(
	condition: () => Promise<boolean>,
	description: string,
): Promise<void> {
	try {
		await browser.waitUntil(condition, {
			timeout: EDITOR_TIMEOUT,
			interval: 200,
			timeoutMsg: description,
		});
	} catch (error) {
		let diagnostics: unknown = "document unavailable";
		try {
			diagnostics = await browser.execute(() => ({
				href: location.href,
				agentPanel:
					document
						.querySelector('[data-testid="desktop-agent-panel"]')
						?.textContent?.slice(0, 800) ?? null,
				timelineElements: Array.from(
					document.querySelectorAll('[data-testid="timeline-element"]'),
				).map((element) => element.textContent?.slice(0, 80) ?? ""),
				activeElement: document.activeElement?.tagName ?? null,
			}));
		} catch {
			// Keep the original wait failure when the document is gone.
		}
		throw new Error(`${description}: ${JSON.stringify(diagnostics)}; ${error}`);
	}
}

async function waitForComposerReady(): Promise<void> {
	await waitFor(
		() =>
			browser.execute((selector: string) => {
				const textarea = document.querySelector<HTMLTextAreaElement>(
					`${selector} textarea`,
				);
				return textarea !== null && !textarea.disabled;
			}, AGENT_PANEL),
		"agent composer did not become ready",
	);
}

async function sendPrompt(prompt: string): Promise<void> {
	await waitForComposerReady();
	const textarea = await $(`${AGENT_PANEL} textarea`);
	await textarea.waitForExist({ timeout: EDITOR_TIMEOUT });
	await textarea.click();
	await textarea.addValue(prompt);
	await browser.waitUntil(async () => (await textarea.getValue()) === prompt, {
		timeout: EDITOR_TIMEOUT,
		timeoutMsg: "agent composer did not receive the typed prompt",
	});
	await $(`${AGENT_PANEL} button[aria-label="Send"]`).click();
}

async function timelineTextState(
	text: string,
): Promise<{ present: boolean; visible: boolean }> {
	return browser.execute((needle: string) => {
		const matches = Array.from(
			document.querySelectorAll('[data-testid="timeline-element"]'),
		).filter((element) => element.textContent?.includes(needle));
		return {
			present: matches.length > 0,
			visible: matches.some((element) => {
				const bounds = element.getBoundingClientRect();
				return bounds.width > 0 && bounds.height > 0;
			}),
		};
	}, text);
}

/** The turn is done once its Undo divider is rendered and the composer frees. */
async function waitForTurnComplete(content: string): Promise<void> {
	await waitFor(
		() =>
			browser.execute(
				(args: { selector: string; needle: string }) => {
					const panel = document.querySelector(args.selector);
					if (!panel) return false;
					const textarea = panel.querySelector<HTMLTextAreaElement>("textarea");
					const hasUndo = Array.from(panel.querySelectorAll("button")).some(
						(button) => button.textContent?.trim() === "Undo",
					);
					return (
						hasUndo &&
						textarea !== null &&
						!textarea.disabled &&
						Boolean(panel.textContent?.includes(args.needle))
					);
				},
				{ selector: AGENT_PANEL, needle: content },
			),
		`agent turn for ${JSON.stringify(content)} did not complete`,
	);
}

async function agentPanelContains(text: string): Promise<boolean> {
	return browser.execute(
		(args: { selector: string; needle: string }) =>
			Boolean(
				document
					.querySelector(args.selector)
					?.textContent?.includes(args.needle),
			),
		{ selector: AGENT_PANEL, needle: text },
	);
}

async function clickLastAgentUndo(): Promise<void> {
	const buttons = await $$(`${AGENT_PANEL} button`).getElements();
	let target: (typeof buttons)[number] | undefined;
	for (const button of buttons) {
		if ((await button.getText()).trim() === "Undo") target = button;
	}
	if (!target) throw new Error("agent turn Undo button was not found");
	await target.click();
}

/** Ctrl+Z / Ctrl+Y only reach the command manager from a non-typable focus. */
async function pressShortcut(keys: string[]): Promise<void> {
	await browser.execute(() => {
		const active = document.activeElement;
		if (active instanceof HTMLElement) active.blur();
	});
	await waitFor(
		() =>
			browser.execute(
				() =>
					document.activeElement === document.body ||
					document.activeElement === null,
			),
		"agent composer kept keyboard focus",
	);
	await browser.keys(keys);
}

async function waitForPersistedTurn(
	content: string,
): Promise<PersistedAgentState> {
	let last: PersistedAgentState | null = null;
	await waitFor(
		async () => {
			last = await readPersistedAgentState();
			return Boolean(
				last?.textContents.includes(content) &&
					last.toolCallNames.includes("add_text"),
			);
		},
		`saved project never recorded the AI text turn for ${JSON.stringify(content)}`,
	);
	const settled = (await readPersistedAgentState()) ?? last;
	if (!settled) throw new Error("saved project record is unavailable");
	return settled;
}

describe("Agent history undo", () => {
	before(async () => {
		if (process.env.RIMECUT_E2E_PLATFORM !== "web")
			throw new Error("agent history undo requires the Web runner");
		await clearAppState();
		await seedLocaleAndAISettings();
		// Pure text project: no media, one manual text element, and every
		// further element is produced by the agent through the real tool path.
		await openNewProject();
		await $(`${AGENT_PANEL} textarea`).waitForExist({
			timeout: EDITOR_TIMEOUT,
		});
		await clickTestId("assets-tab-text");
		await clickTestId("add-to-timeline");
		await waitFor(
			() =>
				browser.execute(
					() =>
						document.querySelectorAll('[data-testid="timeline-element"]')
							.length === 1,
				),
			"manual text did not enter the timeline",
		);
	});

	afterEach(async () => {
		await restoreChatMock();
	});

	it("undoes and redoes the AI-added text with the timeline shortcuts", async () => {
		const content = "AI overlay alpha";
		await installChatMock(content);

		await sendPrompt("add an alpha overlay");
		await waitFor(
			async () => (await timelineTextState(content)).visible,
			`timeline never showed ${JSON.stringify(content)}`,
		);
		await waitForTurnComplete(content);

		await pressShortcut(["Control", "z"]);
		await waitFor(
			async () => !(await timelineTextState(content)).present,
			`timeline still showed ${JSON.stringify(content)} after Ctrl+Z`,
		);
		expect((await timelineTextState(MANUAL_TEXT)).visible).toBe(true);

		await pressShortcut(["Control", "y"]);
		await waitFor(
			async () => (await timelineTextState(content)).visible,
			`timeline did not restore ${JSON.stringify(content)} after Ctrl+Y`,
		);
		expect((await timelineTextState(MANUAL_TEXT)).visible).toBe(true);

		// The redo marks the timeline dirty, so this saved record reflects the
		// finished turn without any state written by the test itself.
		const persisted = await waitForPersistedTurn(content);
		expect(persisted.textContents).toContain(MANUAL_TEXT);
		expect(persisted.textContents).toContain(content);
		expect(persisted.toolCallNames).toContain("add_text");
		expect(persisted.hasAssistantCheckpoint).toBe(true);
		expect(persisted.hasCommandHistory).toBe(false);

		await browser.saveScreenshot(screenshotPath);
	});

	it("removes the turn's timeline text and truncates its chat messages from the Undo button", async () => {
		const previous = "AI overlay alpha";
		const content = "AI overlay beta";
		await installChatMock(content);

		await sendPrompt("add a beta overlay");
		await waitFor(
			async () => (await timelineTextState(content)).visible,
			`timeline never showed ${JSON.stringify(content)}`,
		);
		await waitForTurnComplete(content);
		expect(await agentPanelContains("add a beta overlay")).toBe(true);

		await clickLastAgentUndo();

		await waitFor(
			async () => !(await timelineTextState(content)).present,
			`timeline still showed ${JSON.stringify(content)} after the turn Undo`,
		);
		await waitFor(
			async () => !(await agentPanelContains("add a beta overlay")),
			"agent chat kept the undone turn's user message",
		);
		expect(await agentPanelContains(content)).toBe(false);
		expect(await agentPanelContains("add an alpha overlay")).toBe(true);
		await waitFor(
			async () => (await timelineTextState(previous)).visible,
			`turn Undo also removed ${JSON.stringify(previous)}`,
		);
		expect((await timelineTextState(MANUAL_TEXT)).visible).toBe(true);

		await browser.saveScreenshot(turnUndoScreenshotPath);
	});
});
