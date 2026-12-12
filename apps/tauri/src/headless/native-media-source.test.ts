import { expect, test } from "bun:test";
import { nativeMediaSource } from "./native-media-source";

test("prepared Windows Worker locators become native filesystem paths", () => {
	const source = {
		mediaId: "walking",
		kind: "native-path" as const,
		locator: "http://asset.localhost/C%3A%2Fmedia%2Fwalking%20%23100%25.mp4",
	};
	expect(nativeMediaSource(source)).toEqual({
		...source,
		locator: "C:/media/walking #100%.mp4",
	});
	expect(source.locator).toBe(
		"http://asset.localhost/C%3A%2Fmedia%2Fwalking%20%23100%25.mp4",
	);
});

test("asset schemes preserve POSIX paths and Windows backslashes", () => {
	for (const [url, path] of [
		[
			"asset://localhost/%2FUsers%2Feditor%2Fclip.mp4",
			"/Users/editor/clip.mp4",
		],
		["https://asset.localhost/C%3A%5Cmedia%5Cclip.mp4", "C:\\media\\clip.mp4"],
	]) {
		expect(
			nativeMediaSource({
				mediaId: "video",
				kind: "app-container-path",
				locator: url,
			}).locator,
		).toBe(path);
	}
});

test("native locators and non-path sources remain untouched", () => {
	for (const source of [
		{
			mediaId: "video",
			kind: "native-path" as const,
			locator: "C:/media/clip.mp4",
		},
		{
			mediaId: "video",
			kind: "content-uri" as const,
			locator: "content://media/1",
		},
		{ mediaId: "video", kind: "pool" as const, locator: "project/media" },
		{
			mediaId: "video",
			kind: "remote-url" as const,
			locator: "https://example.com/clip.mp4",
		},
	])
		expect(nativeMediaSource(source)).toBe(source);
});
