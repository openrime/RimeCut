import { afterEach, expect, test } from "bun:test";
import { videoCache as webVideoCache } from "../video-cache/service";
import {
	getRendererVideoCache,
	setRendererVideoCache,
} from "./video-cache-resolver";

afterEach(() => setRendererVideoCache(null));

test("renderer cache defaults to the Worker-safe Web cache", () => {
	expect(getRendererVideoCache()).toBe(webVideoCache);
});

test("Tauri main thread can inject its routed cache", () => {
	const routed = {
		getFrameAt: async () => null,
		getExactFrameAt: async () => null,
		releaseSourceOwner: async () => {},
		hasSecondaryTrack: () => false,
	};
	setRendererVideoCache(routed);
	expect(getRendererVideoCache()).toBe(routed);
});
