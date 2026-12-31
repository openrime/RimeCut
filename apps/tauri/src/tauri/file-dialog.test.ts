import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("iOS PNG saving uses the native destination dialog and preserves cancellation", async () => {
	// Other native shim tests mock file-dialog process-wide. Exercise the real
	// module in a separate host so that those mocks cannot replace this boundary.
	const moduleUrl = new URL("./file-dialog.ts", import.meta.url).href;
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`
import { mock } from "bun:test";
import assert from "node:assert/strict";
let selectedPath = "/Documents/frame.png";
let options;
mock.module("@tauri-apps/plugin-dialog", () => ({
	open: mock(),
	save: async () => { throw new Error("desktop/iOS save must route through host dialog_pick_save_path"); },
}));
mock.module("@tauri-apps/api/path", () => ({
	tempDir: async () => { throw new Error("PNG must not use a temporary iOS destination"); },
}));
mock.module("./commands", () => ({
	invokeCommand: async (cmd, args) => {
		assert.equal(cmd, "dialog_pick_save_path");
		options = args;
		return selectedPath;
	},
}));
globalThis.__TAURI_PLATFORM__ = "ios";
globalThis.document = { body: { dataset: {} } };
// Import after installing the iOS host and dialog boundary mocks.
const { saveExportDialog } = await import(${JSON.stringify(moduleUrl)});
assert.equal(await saveExportDialog("frame.png", "png"), "/Documents/frame.png");
assert.deepEqual(options, {
	defaultPath: "frame.png",
	filters: [{ name: "Image", extensions: ["png"] }],
	title: "Export Image",
});
selectedPath = null;
assert.equal(await saveExportDialog("frame.png", "png"), null);
`,
		],
		{
			stdout: "pipe",
			stderr: "pipe",
			cwd: fileURLToPath(new URL(".", moduleUrl)),
		},
	);
	const [exitCode, stderr] = await Promise.all([
		child.exited,
		new Response(child.stderr).text(),
	]);
	if (exitCode !== 0) throw new Error(stderr);
	expect(exitCode).toBe(0);
});

test("Android export picker routes through android_pick_export and normalizes cancellation", async () => {
	const moduleUrl = new URL("./file-dialog.ts", import.meta.url).href;
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`
import { mock } from "bun:test";
import assert from "node:assert/strict";
const calls = [];
let nextError = null;
let nextUri = "content://com.android.providers.downloads.documents/document/101";
mock.module("@tauri-apps/plugin-dialog", () => ({
	open: mock(),
	save: async () => { throw new Error("Android export must not call desktop plugin-dialog save"); },
}));
mock.module("@tauri-apps/api/path", () => ({
	tempDir: async () => "/data/user/0/org.rimecut.app/cache",
}));
mock.module("./commands", () => ({
	invokeCommand: async (cmd, args) => {
		calls.push([cmd, args]);
		if (nextError) throw nextError;
		return nextUri;
	},
}));
globalThis.__TAURI_PLATFORM__ = "android";
globalThis.document = { body: { dataset: {} } };
const { saveExportDialog } = await import(${JSON.stringify(moduleUrl)});
assert.equal(await saveExportDialog("clip.mp4"), nextUri);
assert.equal(await saveExportDialog("frame.jpg", "jpg"), nextUri);
assert.deepEqual(calls, [
	["android_pick_export", { defaultName: "clip.mp4", mimeType: "video/mp4" }],
	["android_pick_export", { defaultName: "frame.jpg", mimeType: "image/jpeg" }],
]);
nextError = new Error("export target cancelled by user");
assert.equal(await saveExportDialog("clip.mp4"), null);
nextError = new Error("stale activity callback");
assert.equal(await saveExportDialog("clip.mp4"), null);
nextError = new Error("activity bridge unavailable");
await assert.rejects(() => saveExportDialog("clip.mp4"), /activity bridge unavailable/);
`,
		],
		{
			stdout: "pipe",
			stderr: "pipe",
			cwd: fileURLToPath(new URL(".", moduleUrl)),
		},
	);
	const [exitCode, stderr] = await Promise.all([
		child.exited,
		new Response(child.stderr).text(),
	]);
	if (exitCode !== 0) throw new Error(stderr);
	expect(exitCode).toBe(0);
});

test("iOS video writeExportBlob commits to Photos via export_save_to_photos and removes staged temp file", async () => {
	const saveTargetUrl = new URL(
		"../shims/native-save-target.ts",
		import.meta.url,
	).href;
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`
import { mock } from "bun:test";
import assert from "node:assert/strict";
const nativeCalls = [];
const removed = [];
const committed = [];
mock.module("@tauri-apps/plugin-fs", () => ({
	remove: async (path) => { removed.push(path); },
}));
mock.module("../tauri/commands", () => ({
	invokeCommand: async (cmd, payload, options) => {
		if (cmd === "export_write_file_buffer") {
			const headers = options?.headers ?? {};
			if (headers["x-output-final"] === "1") {
				committed.push(decodeURIComponent(headers["x-output-path"] ?? ""));
			}
			return payload instanceof Uint8Array ? payload.byteLength : 0;
		}
		return undefined;
	},
}));
mock.module("../tauri/native-plugin", () => ({
	invokeNative: async (pluginId, cmd, payload) => {
		nativeCalls.push([pluginId, cmd, payload]);
	},
}));
mock.module("../tauri/file-dialog", () => ({
	saveExportDialog: async () => "/tmp/export_1.mp4",
}));
globalThis.__TAURI_PLATFORM__ = "ios";
globalThis.document = { body: { dataset: {} } };
const { writeExportBlob } = await import(${JSON.stringify(saveTargetUrl)});
await writeExportBlob({
	target: { filename: "export_1.mp4", handle: "/tmp/export_1.mp4" },
	blob: new Blob([new Uint8Array([0, 0, 0, 24])], { type: "video/mp4" }),
});
assert.deepEqual(committed, ["/tmp/export_1.mp4"]);
assert.deepEqual(nativeCalls, [
	["native-codec", "export_save_to_photos", { path: "/tmp/export_1.mp4" }],
]);
assert.deepEqual(removed, ["/tmp/export_1.mp4"]);

committed.length = 0;
nativeCalls.length = 0;
removed.length = 0;
await writeExportBlob({
	target: { filename: "frame.png", handle: "/Documents/frame.png" },
	blob: new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }),
});
assert.deepEqual(committed, ["/Documents/frame.png"]);
assert.equal(nativeCalls.length, 0);
assert.equal(removed.length, 0);
`,
		],
		{
			stdout: "pipe",
			stderr: "pipe",
			cwd: fileURLToPath(new URL(".", saveTargetUrl)),
		},
	);
	const [exitCode, stderr] = await Promise.all([
		child.exited,
		new Response(child.stderr).text(),
	]);
	if (exitCode !== 0) throw new Error(stderr);
	expect(exitCode).toBe(0);
});
