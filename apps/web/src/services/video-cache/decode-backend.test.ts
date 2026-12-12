import { expect, test } from "bun:test";
import {
	assignVideoCacheDecodeBackend,
	decodeBackendForCodecProvider,
	shouldRebuildPipelines,
	videoCacheDecodeBackend,
} from "./decode-backend";

test("maps the WebCodecs provider to the web pipeline", () => {
	expect(decodeBackendForCodecProvider("org.rimecut.web-codec")).toBe("web");
});

test("maps every other codec provider to native decode", () => {
	expect(decodeBackendForCodecProvider("org.rimecut.native-windows")).toBe(
		"native",
	);
	expect(decodeBackendForCodecProvider("org.rimecut.native-apple")).toBe(
		"native",
	);
});

test("unknown selections keep the capability-based default", () => {
	expect(decodeBackendForCodecProvider(undefined)).toBeNull();
	expect(decodeBackendForCodecProvider(null)).toBeNull();
});

test("reports a change only when the selection differs", () => {
	assignVideoCacheDecodeBackend(null);
	expect(videoCacheDecodeBackend()).toBeNull();
	expect(assignVideoCacheDecodeBackend("native")).toBe(true);
	expect(videoCacheDecodeBackend()).toBe("native");
	expect(assignVideoCacheDecodeBackend("native")).toBe(false);
	expect(assignVideoCacheDecodeBackend("web")).toBe(true);
	expect(videoCacheDecodeBackend()).toBe("web");
	assignVideoCacheDecodeBackend(null);
});

test("rebuilds pipelines only when the backend actually changes", () => {
	// First projection after boot must not drop a warming session.
	expect(shouldRebuildPipelines(null, "web")).toBe(false);
	expect(shouldRebuildPipelines(null, "native")).toBe(false);
	// A real switch, in either direction, invalidates the old pipelines.
	expect(shouldRebuildPipelines("web", "native")).toBe(true);
	expect(shouldRebuildPipelines("native", "web")).toBe(true);
	// Losing the selection must not leave pipelines on a retired backend.
	expect(shouldRebuildPipelines("web", null)).toBe(true);
});
