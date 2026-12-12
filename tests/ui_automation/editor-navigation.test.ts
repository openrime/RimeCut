import { afterEach, expect, test } from "bun:test";
import { createContext, runInContext } from "node:vm";
import { openNewProject } from "./helpers/editor";

const originalBrowser = Object.getOwnPropertyDescriptor(globalThis, "browser");
const originalDollar = Object.getOwnPropertyDescriptor(globalThis, "$");

afterEach(() => {
	for (const [key, descriptor] of [
		["browser", originalBrowser],
		["$", originalDollar],
	] as const) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});

function navigationHarness({
	replaceDocument = true,
	creationError = false,
} = {}) {
	const clicks = { old: 0, current: 0 };
	function page(kind: keyof typeof clicks) {
		const listeners = new Map<string, Set<(event: object) => void>>();
		const location = {
			pathname: "/projects",
			href: "tauri://localhost/projects",
		};
		const button = {
			disabled: false,
			outerHTML: '<button data-testid="new-project-button"></button>',
			getBoundingClientRect: () => ({
				left: 0,
				top: 0,
				width: 100,
				height: 40,
			}),
			contains: (hit: unknown) => hit === button,
			click() {
				clicks[kind]++;
				if (creationError) {
					for (const listener of listeners.get("unhandledrejection") ?? []) {
						listener({ reason: new Error("Project storage write failed") });
					}
					return;
				}
				location.pathname = "/editor/project-created-once";
				location.href = `tauri://localhost${location.pathname}`;
			},
		};
		const document = {
			documentElement: { dataset: {} },
			readyState: "complete",
			visibilityState: "visible",
			hasFocus: () => true,
			body: { innerText: "Projects" },
			elementFromPoint: () => button,
			querySelector(selector: string) {
				if (selector.includes("new-project-button")) return button;
				if (selector.includes("assets-tab-")) return {};
				return null;
			},
		};
		const context = createContext({
			document,
			location,
			crypto: { randomUUID: () => "previous-document-marker" },
			addEventListener(name: string, listener: (event: object) => void) {
				const entries = listeners.get(name) ?? new Set();
				entries.add(listener);
				listeners.set(name, entries);
			},
			removeEventListener(name: string, listener: (event: object) => void) {
				listeners.get(name)?.delete(listener);
			},
		});
		context.window = context;
		return { context, listeners };
	}
	const old = page("old");
	const current = page("current");
	let active = old;
	let navigationPending = false;
	let oldDocumentChecks = 0;
	Object.defineProperty(globalThis, "browser", {
		configurable: true,
		value: {
			async url() {
				navigationPending = true;
			},
			async execute(
				callback: (...args: never[]) => unknown,
				...args: unknown[]
			) {
				return runInContext(
					`(${callback.toString()})(...${JSON.stringify(args)})`,
					active.context,
				);
			},
			async waitUntil(
				predicate: () => Promise<unknown>,
				options: { timeoutMsg: string },
			) {
				for (let attempt = 0; attempt < 10; attempt++) {
					if (await predicate()) return;
					if (navigationPending && active === old) {
						oldDocumentChecks++;
						if (replaceDocument && oldDocumentChecks === 3) active = current;
					}
				}
				throw new Error(options.timeoutMsg);
			},
			async pause() {},
		},
	});
	Object.defineProperty(globalThis, "$", {
		configurable: true,
		value: async () => ({ async waitForExist() {}, async click() {} }),
	});
	return { clicks, current, oldDocumentChecks: () => oldDocumentChecks };
}

test("new project waits for document replacement even when the old projects page is ready", async () => {
	const harness = navigationHarness();
	await openNewProject();
	expect(harness.oldDocumentChecks()).toBe(3);
	expect(harness.clicks).toEqual({ old: 0, current: 1 });
	expect(harness.current.context.location.pathname).toBe(
		"/editor/project-created-once",
	);
	expect(harness.current.listeners.get("error")?.size).toBe(0);
	expect(harness.current.listeners.get("unhandledrejection")?.size).toBe(0);
});

test("a navigation that never replaces its document cannot create a project", async () => {
	const harness = navigationHarness({ replaceDocument: false });
	await expect(openNewProject()).rejects.toThrow(
		"new projects document did not expose",
	);
	expect(harness.clicks).toEqual({ old: 0, current: 0 });
});

test("project creation rejection preserves the error without a second click", async () => {
	const harness = navigationHarness({ creationError: true });
	await expect(openNewProject()).rejects.toThrow(
		"Project storage write failed",
	);
	expect(harness.clicks).toEqual({ old: 0, current: 1 });
	expect(harness.current.listeners.get("error")?.size).toBe(0);
	expect(harness.current.listeners.get("unhandledrejection")?.size).toBe(0);
});
