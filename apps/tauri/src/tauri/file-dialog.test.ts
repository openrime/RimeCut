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
	save: async (value) => { options = value; return selectedPath; },
}));
mock.module("@tauri-apps/api/path", () => ({
	tempDir: async () => { throw new Error("PNG must not use a temporary iOS destination"); },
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
