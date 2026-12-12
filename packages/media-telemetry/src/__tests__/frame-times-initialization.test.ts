import { expect, test } from "bun:test";
import { homedir } from "node:os";

// Initialization is realm state; isolate failure testing from callers in this test process.
test("synchronous codec requires explicit initialization and caches load failure", async () => {
	const moduleUrl = new URL("../frame-times.ts", import.meta.url).href;
	const code = `
		import { mock, expect } from "bun:test";
		let loads = 0;
		mock.module("rimecut-wasm", () => { loads++; return {}; });
		const codec = await import(${JSON.stringify(moduleUrl)});
		expect(() => codec.encodeVideoFrameTimes([])).toThrow("not initialized");
		expect(() => codec.decodeVideoFrameTimes([0])).toThrow("not initialized");
		const first = codec.initializeVideoFrameTimes();
		expect(codec.initializeVideoFrameTimes()).toBe(first);
		await expect(first).rejects.toThrow("frame timing API");
		await expect(codec.initializeVideoFrameTimes()).rejects.toThrow("frame timing API");
		expect(loads).toBe(1);
	`;
	// The mock supplies WASM; package auto-install from outside the workspace can time out.
	const child = Bun.spawn([process.execPath, "--no-install", "-e", code], {
		// Avoid the repository preload replacing the deliberate missing-API module.
		cwd: homedir(),
		stdout: "pipe",
		stderr: "pipe",
	});
	const stderr = await new Response(child.stderr).text();
	expect(await child.exited, stderr).toBe(0);
});
