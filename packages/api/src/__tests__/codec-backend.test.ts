import { describe, expect, test } from "bun:test";
import {
	CODEC_BACKEND_API_VERSION,
	CodecBackendFailure,
	CodecBackendRouter,
	isCompatibleCodecProtocol,
	NATIVE_CODEC_PROTOCOL_MAJOR,
	resolveCodecProtocol,
	type CodecBackendExtension,
	type CodecBackendId,
	type CodecCapabilities,
} from "../codec-backend";

function capabilities(decode = true, encode = true): CodecCapabilities {
	return {
		protocolVersion: 4,
		platform: "macos",
		decode: {
			available: decode,
			codecs: ["h264", "hevc"],
			sourceKinds: ["file", "native-path"],
			gpuInterop: "metal",
			dualTrack: true,
		},
		encode: {
			available: encode,
			codecs: ["h264", "hevc"],
			containers: ["mp4"],
			audioMux: true,
			gpuInput: true,
		},
	};
}

function backend(
	id: CodecBackendId,
	events: string[],
	options: {
		decode?: boolean;
		encode?: boolean;
		fail?: boolean;
		providerId?: string;
	} = {},
): CodecBackendExtension {
	return {
		id,
		providerId: options.providerId ?? id,
		apiVersion: CODEC_BACKEND_API_VERSION,
		capabilities: () => capabilities(options.decode, options.encode),
		activate({ operation, epoch }) {
			events.push(`${id}:activate:${operation}:${epoch}`);
			if (options.fail) {
				throw new CodecBackendFailure({
					code: "decoder-open-failed",
					recoverable: true,
					platformDetail: "injected failure",
				});
			}
		},
		deactivate({ operation, epoch }) {
			events.push(`${id}:deactivate:${operation}:${epoch}`);
		},
	};
}

describe("CodecBackendRouter", () => {
	test("selects only the explicitly configured backend", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter({ decode: "web", encode: "web" });
		expect(router.register(backend("web", events))).toBe(true);
		expect(router.register(backend("native", events))).toBe(true);

		expect(await router.initialize()).toBe(true);
		expect(router.getSnapshot().decode.selected).toBe("web");
		expect(router.getSnapshot().encode.selected).toBe("web");
		expect(events.some((event) => event.startsWith("native:"))).toBe(false);
	});

	test("keeps WebCodecs as the available encode backend when native encode is unavailable", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter({ decode: "web", encode: "web" });
		router.register(backend("web", events, { encode: true }));
		router.register(backend("native", events, { encode: false }));
		expect(await router.initialize()).toBe(true);
		expect(router.getSnapshot().encode.selected).toBe("web");
		expect(router.getSnapshot().encode.capabilities?.encode.available).toBe(
			true,
		);
	});

	test("keeps a decoder-only native backend out of encode selection", async () => {
		const router = new CodecBackendRouter({ decode: "native", encode: "web" });
		router.register(backend("web", [], { encode: true }));
		router.register(
			backend("native", [], {
				decode: true,
				encode: false,
			}),
		);

		expect(await router.initialize()).toBe(true);
		expect(router.getSnapshot().decode.selected).toBe("native");
		expect(router.getSnapshot().encode.selected).toBe("web");
	});

	test("initializes a native encoder before the adapter-scoped capability recheck", async () => {
		const events: string[] = [];
		let gpuReady = false;
		const router = new CodecBackendRouter({ decode: "web", encode: "native" });
		router.register(backend("web", events));
		router.register({
			...backend("native", events),
			binding: "native",
			capabilities: () => ({
				...capabilities(true, gpuReady),
				platform: "windows",
			}),
			activate({ operation }) {
				events.push(`native:activate:${operation}`);
				gpuReady = true;
			},
		});

		expect(await router.initialize()).toBe(true);
		expect(router.getSnapshot().decode.selected).toBe("web");
		expect(router.getSnapshot().encode.selected).toBe("native");
		expect(router.getSnapshot().encode.capabilities?.encode.available).toBe(
			true,
		);
		expect(events).toContain("native:activate:encode");
	});

	test("keeps native encode unavailable when post-initialization adapter capabilities remain unavailable", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter({ decode: "web", encode: "native" });
		router.register(backend("web", events));
		router.register({
			...backend("native", events),
			binding: "native",
			capabilities: () => ({
				...capabilities(true, false),
				platform: "windows",
			}),
		});

		expect(await router.initialize()).toBe(false);
		expect(events).toContain("native:activate:encode:2");
		expect(router.getSnapshot().decode.selected).toBe("web");
		expect(router.getSnapshot().encode.selected).toBeNull();
		expect(router.getSnapshot().encode.terminalError?.code).toBe(
			"native-video-export-unavailable",
		);
	});

	test.each([
		"unavailable",
		"probe-throws",
		"probe-error",
	])("drains a rejected activated native encoder exactly once and preserves %s diagnosis", async (outcome) => {
		const events: string[] = [];
		const cleanupEntered = Promise.withResolvers<void>();
		const cleanup = Promise.withResolvers<void>();
		let probes = 0;
		const router = new CodecBackendRouter({ decode: "web", encode: "native" });
		router.register(backend("web", events));
		router.register({
			...backend("native", events),
			binding: "native",
			capabilities() {
				if (++probes === 2 && outcome === "probe-error")
					throw new Error("adapter probe failed");
				if (probes === 2 && outcome === "probe-throws")
					throw new CodecBackendFailure({
						code: "native-video-export-unavailable",
						recoverable: true,
						platformDetail: "adapter probe failed",
					});
				return { ...capabilities(true, false), platform: "windows" };
			},
			async deactivate({ operation }) {
				events.push(`native:cleanup:${operation}`);
				cleanupEntered.resolve();
				await cleanup.promise;
				throw new Error("cleanup failed");
			},
		});
		let settled = false;
		const selecting = router.initialize().then((value) => {
			settled = true;
			return value;
		});
		// A missing cleanup reports a failure without hanging on the gate.
		const finished = await Promise.race([
			cleanupEntered.promise.then(() => "cleanup"),
			selecting.then(() => "selection"),
		]);
		expect(finished).toBe("cleanup");
		expect(settled).toBe(false);
		cleanup.resolve();
		expect(await selecting).toBe(false);
		const failure = router.getSnapshot().encode.terminalError;
		expect(failure?.code).toBe(
			outcome === "probe-error"
				? "runtime-initialization-failed"
				: "native-video-export-unavailable",
		);
		expect(failure?.platformDetail).toBe(
			outcome === "unavailable"
				? "native encode is unavailable after activation"
				: "adapter probe failed",
		);
		expect(
			events.filter((event) => event === "native:cleanup:encode"),
		).toHaveLength(1);
		await router.terminate("encode", {
			code: "runtime-initialization-failed",
			recoverable: true,
			platformDetail: "later",
		});
		await router.selectEncode("web");
		expect(
			events.filter((event) => event === "native:cleanup:encode"),
		).toHaveLength(1);
	});

	test("surfaces native failure without activating Web", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter({ decode: "native", encode: "web" });
		router.register(backend("web", events));
		router.register(backend("native", events, { fail: true }));

		expect(await router.selectDecode("native")).toBe(false);
		const snapshot = router.getSnapshot();
		expect(snapshot.decode.selected).toBeNull();
		expect(snapshot.decode.terminalError?.code).toBe("decoder-open-failed");
		expect(snapshot.autoFallbackCount).toBe(0);
		expect(events.some((event) => event.startsWith("web:"))).toBe(false);
	});

	test("switches at a new epoch and tears down the prior backend", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter({ decode: "native", encode: "web" });
		router.register(backend("web", events));
		router.register(backend("native", events));

		expect(await router.selectDecode("native")).toBe(true);
		const nativeEpoch = router.getSnapshot().decode.epoch;
		expect(await router.selectDecode("web")).toBe(true);
		const webState = router.getSnapshot().decode;
		expect(webState.selected).toBe("web");
		expect(webState.epoch).toBeGreaterThan(nativeEpoch);
		expect(
			events.some((event) => event.startsWith("native:deactivate:decode:")),
		).toBe(true);
	});

	test("re-selecting the active backend does not tear its session down", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter({ decode: "native", encode: "web" });
		router.register(backend("web", events));
		router.register(backend("native", events));
		expect(await router.selectDecode("native")).toBe(true);
		const active = router.getSnapshot().decode;
		events.length = 0;

		expect(await router.selectDecode("native")).toBe(true);
		const after = router.getSnapshot().decode;
		expect(after.selected).toBe("native");
		expect(after.epoch).toBe(active.epoch);
		expect(events).toEqual([]);
	});

	test("keeps repeated mobile-style switches generation ordered", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter({ decode: "native", encode: "web" });
		router.register(backend("web", events));
		router.register(backend("native", events));
		let previousEpoch = 0;

		for (let index = 0; index < 8; index++) {
			const preference = index % 2 === 0 ? "native" : "web";
			expect(await router.selectDecode(preference)).toBe(true);
			const state = router.getSnapshot().decode;
			expect(state.selected).toBe(preference);
			expect(state.epoch).toBeGreaterThan(previousEpoch);
			previousEpoch = state.epoch;
		}

		expect(
			events.filter((event) => event.includes(":deactivate:decode:")).length,
		).toBe(7);
	});

	test("terminates a failed active backend without selecting its peer", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter({ decode: "native", encode: "web" });
		router.register(backend("web", events));
		router.register(backend("native", events));
		expect(await router.selectDecode("native")).toBe(true);
		events.length = 0;

		expect(
			await router.terminate("decode", {
				code: "fence-timeout",
				recoverable: false,
				platformDetail: "GPU fence did not signal",
			}),
		).toBe(true);
		const state = router.getSnapshot().decode;
		expect(state.selected).toBeNull();
		expect(state.terminalError?.code).toBe("fence-timeout");
		expect(events.some((event) => event.startsWith("web:"))).toBe(false);
	});

	test("does not replace an explicit selection with a stale transition", async () => {
		const events: string[] = [];
		let releaseNative: (() => void) | undefined;
		const nativeReady = new Promise<void>((resolve) => {
			releaseNative = resolve;
		});
		const native = backend("native", events);
		native.capabilities = async () => {
			await nativeReady;
			return capabilities();
		};
		const router = new CodecBackendRouter({ decode: "native", encode: "web" });
		router.register(backend("web", events));
		router.register(native);

		const stale = router.selectDecode("native");
		expect(await router.selectDecode("web")).toBe(true);
		releaseNative?.();
		expect(await stale).toBe(false);
		expect(router.getSnapshot().decode.selected).toBe("web");
	});

	test("registers and routes third-party codec providers by arbitrary vendor id and negotiates major/minor protocol capabilities", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter({ decode: "web", encode: "web" });
		router.register(
			backend("web", events, { providerId: "org.rimecut.web-codec" }),
		);
		router.register(
			backend("com.acme.vaapi-codec", events, {
				providerId: "com.acme.vaapi-codec",
			}),
		);

		expect(router.list().map((entry) => entry.id)).toEqual([
			"web",
			"com.acme.vaapi-codec",
		]);
		expect(router.findByProviderId("com.acme.vaapi-codec")?.id).toBe(
			"com.acme.vaapi-codec",
		);
		expect(await router.selectDecode("com.acme.vaapi-codec")).toBe(true);
		expect(router.getSnapshot().decode.selected).toBe("com.acme.vaapi-codec");
		expect(events).toContain("com.acme.vaapi-codec:activate:decode:1");

		const capsWithMinor = {
			...capabilities(),
			protocolVersion: NATIVE_CODEC_PROTOCOL_MAJOR,
			protocol: {
				major: NATIVE_CODEC_PROTOCOL_MAJOR,
				minor: 5,
				capabilities: ["exact-decode", "dmabuf-v1"],
			},
		};
		expect(resolveCodecProtocol(capsWithMinor)).toEqual({
			major: NATIVE_CODEC_PROTOCOL_MAJOR,
			minor: 5,
			capabilities: ["exact-decode", "dmabuf-v1"],
		});
		expect(
			isCompatibleCodecProtocol(capsWithMinor, NATIVE_CODEC_PROTOCOL_MAJOR, [
				"dmabuf-v1",
			]),
		).toBe(true);
		expect(
			isCompatibleCodecProtocol(capsWithMinor, NATIVE_CODEC_PROTOCOL_MAJOR, [
				"missing-cap",
			]),
		).toBe(false);
		expect(
			isCompatibleCodecProtocol(
				{ ...capsWithMinor, protocol: { major: 3, minor: 9 } },
				NATIVE_CODEC_PROTOCOL_MAJOR,
			),
		).toBe(false);
	});
});
