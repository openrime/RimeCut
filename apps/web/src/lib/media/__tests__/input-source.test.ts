import { describe, expect, test } from "bun:test";
import { BlobSource } from "mediabunny";
import { mediaInputSourceAdapter } from "../input-source";

describe("web MediaSource adapter", () => {
	test("preserves file-backed Mediabunny and Blob reads", async () => {
		const file = new File([Uint8Array.of(1, 2, 3)], "clip.mp4", {
			type: "video/mp4",
		});
		const source = { kind: "file" as const, file };

		expect(mediaInputSourceAdapter.create(source)).toBeInstanceOf(BlobSource);
		expect(await mediaInputSourceAdapter.readBlob(source)).toBe(file);
	});

	test.each([
		{ kind: "native-path" as const, path: "/tmp/clip.mp4" },
		{ kind: "app-container-path" as const, path: "/data/clip.mp4" },
		{
			kind: "content-uri" as const,
			uri: "content://media/video/42",
			capabilityId: "content://media/video/42",
			grantDisposition: "persisted" as const,
		},
	])("rejects $kind instead of assuming a Blob", (source) => {
		expect(() => mediaInputSourceAdapter.create(source)).toThrow(
			`Media source "${source.kind}" is not readable in a web build`,
		);
	});
});
