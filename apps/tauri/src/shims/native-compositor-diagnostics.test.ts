import { expect, test } from "bun:test";
import { decodeNativeTextureSnapshot } from "./native-compositor-diagnostics";

test("diagnostic snapshot requires a matching request and bounds metadata", () => {
	const value = decodeNativeTextureSnapshot(
		{
			requestId: "req-1",
			epoch: 7,
			runtimeAvailable: true,
			sampledAtMs: 10,
			limit: 128,
			possiblyTruncated: false,
			entries: [
				{
					textureKey: "a".repeat(64),
					publicationState: "present-at-sample",
					width: 8,
					height: 4,
					privatePath: "should-not-leak",
				},
			],
		},
		"req-1",
	);
	expect(value.entries[0]?.textureKey).toBe("a".repeat(64));
	expect(Object.hasOwn(value.entries[0] ?? {}, "nativeId")).toBe(false);
	expect(Object.hasOwn(value.entries[0] ?? {}, "privatePath")).toBe(false);
	expect(() =>
		decodeNativeTextureSnapshot({ requestId: "wrong", entries: [] }, "req-1"),
	).toThrow();
	expect(() =>
		decodeNativeTextureSnapshot(
			{ requestId: "req-1", entries: Array(129).fill({}) },
			"req-1",
		),
	).toThrow();
});
