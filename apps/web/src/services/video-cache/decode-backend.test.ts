import { expect, test } from "bun:test";
import {
	assignVideoCacheDecodeBackend,
	clearCodecProviderPluginIds,
	decodeBackendForCodecProvider,
	registerCodecProviderPluginId,
	resolveNativePluginIdForCodecProvider,
	shouldRebuildPipelines,
	videoCacheDecodeBackend,
	videoCacheNativePluginId,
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
	// Switching between two distinct native codec plugins rebuilds pipelines,
	// while re-projecting the same native plugin preserves live producers.
	expect(
		shouldRebuildPipelines(
			"native",
			"native",
			"native-codec",
			"acme-vaapi-native",
		),
	).toBe(true);
	expect(
		shouldRebuildPipelines(
			"native",
			"native",
			"acme-vaapi-native",
			"acme-vaapi-native",
		),
	).toBe(false);
});

test("resolves third-party codec provider plugin IDs and tracks native plugin transitions", () => {
	clearCodecProviderPluginIds();
	assignVideoCacheDecodeBackend(null);
	try {
		registerCodecProviderPluginId("com.acme.vaapi-codec", "acme-vaapi-native");
		expect(resolveNativePluginIdForCodecProvider("org.rimecut.web-codec")).toBe(
			null,
		);
		expect(
			resolveNativePluginIdForCodecProvider("org.rimecut.native-windows"),
		).toBe("native-codec");
		expect(resolveNativePluginIdForCodecProvider("com.acme.vaapi-codec")).toBe(
			"acme-vaapi-native",
		);

		expect(assignVideoCacheDecodeBackend("native", "native-codec")).toBe(true);
		expect(videoCacheNativePluginId()).toBe("native-codec");
		expect(assignVideoCacheDecodeBackend("native", "native-codec")).toBe(false);
		expect(assignVideoCacheDecodeBackend("native", "acme-vaapi-native")).toBe(
			true,
		);
		expect(videoCacheNativePluginId()).toBe("acme-vaapi-native");
	} finally {
		clearCodecProviderPluginIds();
		assignVideoCacheDecodeBackend(null);
	}
});
