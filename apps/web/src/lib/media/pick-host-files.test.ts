import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { fileUploadSource } from "./file-upload-source";
import { pickHostFiles } from "./pick-host-files";

const originalDocument = Object.getOwnPropertyDescriptor(
	globalThis,
	"document",
);
let attached = 0;
let input: {
	files: File[];
	onchange: (() => void) | null;
	oncancel: (() => void) | null;
	remove: () => void;
};
const pick = spyOn(fileUploadSource, "pick");
const normalize = spyOn(fileUploadSource, "normalize");
beforeEach(() => {
	attached = 0;
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: {
			createElement: () => {
				input = {
					files: [],
					onchange: null,
					oncancel: null,
					remove: () => {
						attached -= 1;
					},
				};
				return input;
			},
			body: {
				append: () => {
					attached += 1;
				},
			},
		},
	});
});
afterEach(() => {
	pick.mockReset();
	normalize.mockReset();
	if (originalDocument)
		Object.defineProperty(globalThis, "document", originalDocument);
	else Reflect.deleteProperty(globalThis, "document");
});

test("source selection requests no File callback and removes the temporary input", async () => {
	pick.mockImplementation(({ onSourcesSelected, onFilesSelected }) => {
		expect(onFilesSelected).toBeUndefined();
		onSourcesSelected?.([{ kind: "native-path", path: "large.mp4" }]);
	});
	await expect(pickHostFiles("video/*", true)).resolves.toEqual([
		{ kind: "native-path", path: "large.mp4" },
	]);
	expect(attached).toBe(0);
	expect(normalize).not.toHaveBeenCalled();
});

test("File selection rejects locator completion and receives local files directly", async () => {
	const file = new File(["lut"], "lookup.png");
	pick.mockImplementation(({ onFilesSelected, onSourcesSelected }) => {
		expect(onSourcesSelected).toBeUndefined();
		onFilesSelected?.([file]);
	});
	await expect(pickHostFiles(".png", false, "files")).resolves.toEqual([
		{ kind: "file", file },
	]);
	expect(attached).toBe(0);
});

test("native cancellation settles and cleans up; duplicate completion is ignored", async () => {
	pick.mockImplementation(({ onCancelled, onSourcesSelected }) => {
		onCancelled?.();
		onSourcesSelected?.([]);
	});
	await expect(pickHostFiles("*")).resolves.toEqual([]);
	expect(attached).toBe(0);
});

test("synchronous and asynchronous picker errors settle and clean up", async () => {
	for (const implementation of [
		() => {
			throw new Error("picker failed");
		},
		async () => {
			throw new Error("picker failed");
		},
	]) {
		pick.mockImplementation(implementation);
		await expect(pickHostFiles("*")).rejects.toThrow("picker failed");
		expect(attached).toBe(0);
	}
});

test("Web change and cancel events still settle while source normalization errors clean up", async () => {
	pick.mockImplementation(() => undefined);
	normalize.mockImplementation(() => {
		throw new Error("normalization failed");
	});
	const pending = pickHostFiles("*");
	input.onchange?.();
	await expect(pending).rejects.toThrow("normalization failed");
	expect(attached).toBe(0);
	const cancelled = pickHostFiles("*");
	input.oncancel?.();
	await expect(cancelled).resolves.toEqual([]);
	expect(attached).toBe(0);
});
