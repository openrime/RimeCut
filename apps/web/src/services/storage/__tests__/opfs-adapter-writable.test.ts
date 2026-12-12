import { afterEach, expect, test } from "bun:test";
import { OPFSAdapter } from "../opfs-adapter";

interface FilesHarness {
	readonly openedWith: Array<[string, unknown]>;
	readonly writes: unknown[];
	readonly closed: string[];
	readonly aborted: string[];
	readonly adapter: OPFSAdapter;
}

const originalNavigator = Object.getOwnPropertyDescriptor(
	globalThis,
	"navigator",
);

function createFilesHarness(): FilesHarness {
	const openedWith: Array<[string, unknown]> = [];
	const writes: unknown[] = [];
	const closed: string[] = [];
	const aborted: string[] = [];
	let currentKey = "";
	const writable = {
		async write(chunk: unknown) {
			writes.push(chunk);
		},
		async close() {
			closed.push(currentKey);
		},
		async abort() {
			aborted.push(currentKey);
		},
	};
	const fileHandle = {
		async createWritable() {
			return writable;
		},
	};
	const directory = {
		async getFileHandle(name: string, options?: { create?: boolean }) {
			currentKey = name;
			openedWith.push([name, options]);
			return fileHandle;
		},
	};
	const root = {
		async getDirectoryHandle() {
			return directory;
		},
	};
	Object.defineProperty(globalThis, "navigator", {
		value: { storage: { getDirectory: async () => root } },
		configurable: true,
	});
	return {
		openedWith,
		writes,
		closed,
		aborted,
		adapter: new OPFSAdapter("prj-1"),
	};
}

function writtenBytes(chunk: unknown): number[] {
	if (chunk instanceof Uint8Array) return [...chunk];
	throw new Error("expected Uint8Array chunk");
}

afterEach(() => {
	if (originalNavigator) {
		Object.defineProperty(globalThis, "navigator", originalNavigator);
	} else {
		Reflect.deleteProperty(globalThis, "navigator");
	}
});

test("createWritable opens the key in the adapter directory with create", async () => {
	const harness = createFilesHarness();
	const writable = await harness.adapter.createWritable("export-42.mp4");
	await writable.write(new Uint8Array([1, 2, 3]));
	await writable.write(new Uint8Array([4]));
	await writable.close();

	expect(harness.openedWith).toEqual([["export-42.mp4", { create: true }]]);
	expect(harness.writes.map(writtenBytes)).toEqual([[1, 2, 3], [4]]);
	expect(harness.closed).toEqual(["export-42.mp4"]);
	expect(harness.aborted).toEqual([]);
});

test("abort marks the stream aborted so callers can drop partial output", async () => {
	const harness = createFilesHarness();
	const writable = await harness.adapter.createWritable("partial.mp4");
	await writable.write(new Uint8Array([1, 2]));
	await writable.abort(new Error("commit failed"));

	expect(harness.aborted).toEqual(["partial.mp4"]);
	expect(harness.closed).toEqual([]);
});

test("set reuses the streaming writer for whole-file writes", async () => {
	const harness = createFilesHarness();
	const file = new File([new Uint8Array([7, 8])], "existing.mp4");
	await harness.adapter.set("existing.mp4", file);

	expect(harness.openedWith).toEqual([["existing.mp4", { create: true }]]);
	expect(harness.writes).toHaveLength(1);
	expect(harness.writes[0]).toBe(file);
	expect(harness.closed).toEqual(["existing.mp4"]);
});
