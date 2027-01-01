import { beforeEach, describe, expect, mock, test } from "bun:test";

(globalThis as Record<string, unknown>).__TAURI_PLATFORM__ ??= "windows";

const invokedBatches: string[][] = [];
let nextResult = true;

const invokeCommandMock = mock(async (cmd: string, args?: unknown) => {
	if (cmd === "media_authorize_project_paths") {
		const paths = (args as { paths: string[] }).paths;
		invokedBatches.push(paths);
		return nextResult;
	}
	throw new Error(`unexpected command ${cmd}`);
});

mock.module("../tauri/commands", () => ({
	invokeCommand: invokeCommandMock,
}));

const { authorizeProjectMediaLocator } = await import("./project-file-io");

describe("authorizeProjectMediaLocator", () => {
	beforeEach(() => {
		invokedBatches.length = 0;
		nextResult = true;
		invokeCommandMock.mockClear();
	});

	test("deduplicates and chunks more than 512 locators across batches", async () => {
		const locators: string[] = [];
		for (let i = 0; i < 600; i++) {
			locators.push(`/clips/clip-${i}.mp4`);
		}
		// Add duplicate entries to confirm deduplication before batching.
		locators.push("/clips/clip-0.mp4", "/clips/clip-1.mp4");

		const approved = await authorizeProjectMediaLocator(locators);
		expect(approved).toBe(true);
		expect(invokedBatches).toHaveLength(2);
		expect(invokedBatches[0]).toHaveLength(512);
		expect(invokedBatches[1]).toHaveLength(88);
	});

	test("stops immediately when a batch is rejected", async () => {
		nextResult = false;
		const locators = Array.from({ length: 600 }, (_, i) => `/clips/${i}.mp4`);

		const approved = await authorizeProjectMediaLocator(locators);
		expect(approved).toBe(false);
		expect(invokedBatches).toHaveLength(1);
	});
});
