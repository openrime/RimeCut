import { afterEach, expect, test } from "bun:test";
import { dismissExportDialog } from "./export-dialog";

const originalSelector = Object.getOwnPropertyDescriptor(globalThis, "$");
const originalBrowser = Object.getOwnPropertyDescriptor(globalThis, "browser");

afterEach(() => {
	for (const [key, descriptor] of [
		["$", originalSelector],
		["browser", originalBrowser],
	] as const) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});

function surface({ active, dialog }: { active: boolean; dialog: boolean }) {
	const calls: string[] = [];
	Object.defineProperty(globalThis, "$", {
		configurable: true,
		value: async (selector: string) => {
			const cancel = selector.includes("cancel");
			return {
				isExisting: async () => (cancel ? active : dialog),
				click: async () => {
					calls.push("cancel");
					active = false;
				},
				waitForExist: async ({ reverse }: { reverse: boolean }) => {
					expect(reverse).toBe(true);
					expect(cancel ? active : dialog).toBe(false);
					calls.push(cancel ? "cancel-settled" : "dialog-closed");
				},
			};
		},
	});
	Object.defineProperty(globalThis, "browser", {
		configurable: true,
		value: {
			keys: async (key: string) => {
				expect(key).toBe("Escape");
				calls.push("escape");
				dialog = false;
			},
		},
	});
	return calls;
}

test("failed export cleanup waits for real cancellation before dismissing the dialog", async () => {
	const calls = surface({ active: true, dialog: true });
	await dismissExportDialog();
	expect(calls).toEqual([
		"cancel",
		"cancel-settled",
		"escape",
		"dialog-closed",
	]);
});

test("unsupported idle export dismisses without attempting a disabled confirmation", async () => {
	const calls = surface({ active: false, dialog: true });
	await dismissExportDialog();
	expect(calls).toEqual(["escape", "dialog-closed"]);
});

test("cleanup leaves a test without an export dialog alone", async () => {
	const calls = surface({ active: false, dialog: false });
	await dismissExportDialog();
	expect(calls).toEqual([]);
});
