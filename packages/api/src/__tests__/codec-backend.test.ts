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
		activate({ epoch }) {
			events.push(`${id}:activate:${epoch}`);
			if (options.fail) {
				throw new CodecBackendFailure({
					code: "decoder-open-failed",
					recoverable: true,
					platformDetail: "injected failure",
				});
			}
		},
		deactivate({ epoch }) {
			events.push(`${id}:deactivate:${epoch}`);
		},
	};
}

describe("CodecBackendRouter", () => {
	test("selects only the explicitly configured backend", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter("web");
		expect(router.register(backend("web", events))).toBe(true);
		expect(router.register(backend("native", events))).toBe(true);

		expect(await router.initialize()).toBe(true);
		expect(router.getSnapshot().selected).toBe("web");
		expect(events.some((event) => event.startsWith("native:"))).toBe(false);
	});

	test("allows activating a decoder-only native backend while exposing encode.available = false for export policy", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter("native");
		router.register(backend("web", events, { decode: true, encode: true }));
		router.register(backend("native", events, { decode: true, encode: false }));

		expect(await router.initialize()).toBe(true);
		expect(router.getSnapshot().selected).toBe("native");
		expect(router.getSnapshot().capabilities?.decode.available).toBe(true);
		expect(router.getSnapshot().capabilities?.encode.available).toBe(false);
	});

	test("refreshes post-activation capabilities so adapter-scoped encode capabilities become visible after GPU init", async () => {
		const events: string[] = [];
		let gpuReady = false;
		const router = new CodecBackendRouter("native");
		router.register(backend("web", events));
		router.register({
			...backend("native", events),
			binding: "native",
			capabilities: () => ({
				...capabilities(true, gpuReady),
				platform: "windows",
				decode: {
					...capabilities(true, gpuReady).decode,
					gpuInterop: gpuReady ? "d3d11" : "none",
				},
			}),
			activate() {
				events.push("native:activate");
				gpuReady = true;
			},
		});

		expect(await router.initialize()).toBe(true);
		expect(router.getSnapshot().selected).toBe("native");
		expect(router.getSnapshot().capabilities?.decode.gpuInterop).toBe("d3d11");
		expect(router.getSnapshot().capabilities?.encode.available).toBe(true);
		expect(events).toContain("native:activate");
	});

	test.each([
		"unavailable",
		"probe-throws",
		"probe-error",
	])("drains a rejected activated backend exactly once and preserves %s diagnosis", async (outcome) => {
		const events: string[] = [];
		const cleanupEntered = Promise.withResolvers<void>();
		const cleanup = Promise.withResolvers<void>();
		let probes = 0;
		const router = new CodecBackendRouter("native");
		router.register(backend("web", events));
		router.register({
			...backend("native", events),
			binding: "native",
			capabilities() {
				if (++probes === 2) {
					if (outcome === "probe-error")
						throw new Error("adapter probe failed");
					if (outcome === "probe-throws")
						throw new CodecBackendFailure({
							code: "native-media-unavailable",
							recoverable: true,
							platformDetail: "adapter probe failed",
						});
					return { ...capabilities(false, false), platform: "windows" };
				}
				return { ...capabilities(true, false), platform: "windows" };
			},
			async deactivate() {
				events.push("native:cleanup");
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
		const finished = await Promise.race([
			cleanupEntered.promise.then(() => "cleanup"),
			selecting.then(() => "selection"),
		]);
		expect(finished).toBe("cleanup");
		expect(settled).toBe(false);
		cleanup.resolve();
		expect(await selecting).toBe(false);
		const failure = router.getSnapshot().terminalError;
		expect(failure?.code).toBe(
			outcome === "probe-error"
				? "runtime-initialization-failed"
				: "native-media-unavailable",
		);
		expect(failure?.platformDetail).toBe(
			outcome === "unavailable"
				? "native codec backend is unavailable after activation"
				: "adapter probe failed",
		);
		expect(events.filter((event) => event === "native:cleanup")).toHaveLength(
			1,
		);
		await router.terminate({
			code: "runtime-initialization-failed",
			recoverable: true,
			platformDetail: "later",
		});
		await router.select("web");
		expect(events.filter((event) => event === "native:cleanup")).toHaveLength(
			1,
		);
	});

	test("surfaces native failure without activating Web", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter("native");
		router.register(backend("web", events));
		router.register(backend("native", events, { fail: true }));

		expect(await router.select("native")).toBe(false);
		const snapshot = router.getSnapshot();
		expect(snapshot.selected).toBeNull();
		expect(snapshot.terminalError?.code).toBe("decoder-open-failed");
		expect(snapshot.autoFallbackCount).toBe(0);
		expect(events.some((event) => event.startsWith("web:"))).toBe(false);
	});

	test("switches at a new epoch and tears down the prior backend", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter("native");
		router.register(backend("web", events));
		router.register(backend("native", events));

		expect(await router.select("native")).toBe(true);
		const nativeEpoch = router.getSnapshot().epoch;
		expect(await router.select("web")).toBe(true);
		const webState = router.getSnapshot();
		expect(webState.selected).toBe("web");
		expect(webState.epoch).toBeGreaterThan(nativeEpoch);
		expect(events.some((event) => event.startsWith("native:deactivate:"))).toBe(
			true,
		);
	});

	test("re-selecting the active backend does not tear its session down", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter("native");
		router.register(backend("web", events));
		router.register(backend("native", events));
		expect(await router.select("native")).toBe(true);
		const active = router.getSnapshot();
		events.length = 0;

		expect(await router.select("native")).toBe(true);
		const after = router.getSnapshot();
		expect(after.selected).toBe("native");
		expect(after.epoch).toBe(active.epoch);
		expect(events).toEqual([]);
	});

	test("keeps repeated mobile-style switches generation ordered", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter("native");
		router.register(backend("web", events));
		router.register(backend("native", events));
		let previousEpoch = 0;

		for (let index = 0; index < 8; index++) {
			const preference = index % 2 === 0 ? "native" : "web";
			expect(await router.select(preference)).toBe(true);
			const state = router.getSnapshot();
			expect(state.selected).toBe(preference);
			expect(state.epoch).toBeGreaterThan(previousEpoch);
			previousEpoch = state.epoch;
		}

		expect(
			events.filter((event) => event.includes(":deactivate:")).length,
		).toBe(7);
	});

	test("terminates a failed active backend without selecting its peer", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter("native");
		router.register(backend("web", events));
		router.register(backend("native", events));
		expect(await router.select("native")).toBe(true);
		events.length = 0;

		expect(
			await router.terminate({
				code: "fence-timeout",
				recoverable: false,
				platformDetail: "GPU fence did not signal",
			}),
		).toBe(true);
		const state = router.getSnapshot();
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
		const router = new CodecBackendRouter("native");
		router.register(backend("web", events));
		router.register(native);

		const stale = router.select("native");
		expect(await router.select("web")).toBe(true);
		releaseNative?.();
		expect(await stale).toBe(false);
		expect(router.getSnapshot().selected).toBe("web");
	});

	test("registers and routes third-party codec providers by arbitrary vendor id and negotiates major/minor protocol capabilities", async () => {
		const events: string[] = [];
		const router = new CodecBackendRouter("web");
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
		expect(await router.select("com.acme.vaapi-codec")).toBe(true);
		expect(router.getSnapshot().selected).toBe("com.acme.vaapi-codec");
		expect(events).toContain("com.acme.vaapi-codec:activate:1");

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
