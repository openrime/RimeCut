import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("native file upload honors source-vs-file mode and terminal cancel/error callbacks", async () => {
	// Exercise native-file-upload in an isolated Bun host so Tauri dialog/fs
	// module mocks and __TAURI_PLATFORM__ never leak across --parallel=1 runs.
	const moduleUrl = new URL("./native-file-upload.ts", import.meta.url).href;
	const tauriRoot = fileURLToPath(new URL("../..", import.meta.url));
	const child = Bun.spawn(
		[
			process.execPath,
			"--eval",
			`
import { mock } from "bun:test";
import assert from "node:assert/strict";

globalThis.__TAURI_PLATFORM__ = "windows";
let selected = null;
let pickerError;
const readFile = mock(async () => new Uint8Array([80, 78, 71]));
mock.module("@tauri-apps/plugin-fs", () => ({ readFile }));
mock.module("@tauri-apps/plugin-dialog", () => ({
	open: async () => {
		if (pickerError) throw pickerError;
		return selected;
	},
}));
mock.module("@tauri-apps/api/core", () => ({ invoke: async () => undefined }));
mock.module("../tauri/commands", () => ({
	invokeCommand: async () => undefined,
}));
const { fileUploadSource } = await import(${JSON.stringify(moduleUrl)});
const input = {};

// 1. Source mode completes with locators and never reads whole files.
selected = ["large-a.mp4", "large-b.mp4"];
let receivedSources = null;
let filesCalled = false;
await fileUploadSource.pick({
	input,
	multiple: true,
	selectionMode: "sources",
	onSourcesSelected: (sources) => { receivedSources = sources; },
	onFilesSelected: () => { filesCalled = true; },
});
assert.deepEqual(receivedSources, [
	{ kind: "native-path", path: "large-a.mp4" },
	{ kind: "native-path", path: "large-b.mp4" },
]);
assert.equal(readFile.mock.calls.length, 0);
assert.equal(filesCalled, false);

// 2. Legacy source consumers also avoid File materialization.
selected = "large.mp4";
await fileUploadSource.pick({
	input,
	multiple: false,
	onSourcesSelected() {},
	onFilesSelected() {},
});
assert.equal(readFile.mock.calls.length, 0);

// 3. File-only mode supplies an actual local File for LUT and relink consumers.
selected = "C:/media/lut.png";
let files = [];
let sourcesCalled = false;
await fileUploadSource.pick({
	input,
	accept: ".cube,.png",
	multiple: false,
	selectionMode: "files",
	onSourcesSelected: () => { sourcesCalled = true; },
	onFilesSelected: (value) => { files = value; },
});
assert.equal(readFile.mock.calls.length, 1);
assert.equal(files[0]?.name, "lut.png");
assert.equal(await files[0]?.text(), "PNG");
assert.equal(sourcesCalled, false);

// 4. Cancel and dialog errors produce explicit terminal callbacks.
readFile.mockClear();
selected = null;
pickerError = undefined;
let cancelledCount = 0;
let caughtError = null;
const options = {
	input,
	multiple: false,
	onCancelled: () => { cancelledCount += 1; },
	onError: (err) => { caughtError = err; },
};
await fileUploadSource.pick(options);
assert.equal(cancelledCount, 1);
selected = [];
await fileUploadSource.pick(options);
assert.equal(cancelledCount, 2);
pickerError = new Error("dialog denied");
await fileUploadSource.pick(options);
assert.equal(caughtError, pickerError);
assert.equal(readFile.mock.calls.length, 0);
`,
		],
		{
			stdout: "pipe",
			stderr: "pipe",
			cwd: tauriRoot,
		},
	);
	const [exitCode, stderr] = await Promise.all([
		child.exited,
		new Response(child.stderr).text(),
	]);
	if (exitCode !== 0) throw new Error(stderr);
	expect(exitCode).toBe(0);
});
