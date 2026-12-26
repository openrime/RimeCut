import { expect, test } from "bun:test";
import { createRuntimeProviderFactories } from "./runtime-providers";
import { setWorkerNativeBinaryInvoke } from "../../../web/src/lib/headless/worker-native-binary";
import { clearCodecProviderPluginIds } from "../../../web/src/services/video-cache/decode-backend";
import {
	NativeProducer,
	resumeNativeProducers,
	setActiveNativeVideoPluginId,
	setNativeVideoInvokeExecutor,
} from "../../../web/src/services/video-cache/native-producer";
import {
	setVideoCacheDecodeBackend,
	syncVideoCacheDecodeProvider,
	videoCache,
} from "../../../web/src/services/video-cache/service";

test("runtime leases drain a late native open, reject competing sessions, and ignore retired generations", async () => {
	const factories = createRuntimeProviderFactories("windows");
	const web = factories.find(
		(f) =>
			f.descriptor.capability === "runtime.media.codec/v1" &&
			f.descriptor.compatibility?.gpuBinding === "web",
	);
	const native = factories.find(
		(f) =>
			f.descriptor.capability === "runtime.media.codec/v1" &&
			f.descriptor.compatibility?.gpuBinding === "native",
	);
	if (!web || !native) throw new Error("runtime pair missing");
	const old = await native.acquire({ sessionId: "first", platform: "windows" });
	await old.activate();
	await expect(
		native.acquire({ sessionId: "second", platform: "windows" }),
	).rejects.toThrow("another session");
	const opened = Promise.withResolvers<{
		width: number;
		height: number;
		durationSecs: number;
		frameRate: number;
		videoTrackCount: number;
	}>();
	const closed: string[] = [];
	setNativeVideoInvokeExecutor(
		async <T>(
			_plugin: string,
			command: string,
			payload?: unknown,
		): Promise<T> => {
			if (command === "media_open") return (await opened.promise) as T;
			if (command === "media_close")
				closed.push((payload as { mediaId: string }).mediaId);
			return null as T;
		},
	);
	const producer = new NativeProducer({ mediaId: "same", path: "fixture.mp4" });
	const opening = producer.init(null);
	let drained = false;
	const drain = old.drain().then(() => {
		drained = true;
	});
	await Promise.resolve();
	expect(drained).toBe(false);
	opened.resolve({
		width: 2,
		height: 2,
		durationSecs: 1,
		frameRate: 30,
		videoTrackCount: 1,
	});
	await opening;
	await drain;
	expect(closed).toHaveLength(1);
	await old.deactivate();
	const next = await web.acquire({ sessionId: "first", platform: "windows" });
	await next.activate();
	await old.dispose();
	await expect(
		web.acquire({ sessionId: "second", platform: "windows" }),
	).rejects.toThrow("another session");
	await next.dispose();
	const independent = await web.acquire({
		sessionId: "second",
		platform: "windows",
	});
	await independent.dispose();
	setNativeVideoInvokeExecutor(null);
	resumeNativeProducers();
});

test("ordinary deactivation closes producers before dropping the ownership token", async () => {
	const factory = createRuntimeProviderFactories("windows").find(
		(f) =>
			f.descriptor.capability === "runtime.media.codec/v1" &&
			f.descriptor.compatibility?.gpuBinding === "native",
	);
	if (!factory) throw new Error("native factory missing");
	const closed: string[] = [];
	setNativeVideoInvokeExecutor(
		async <T>(
			_plugin: string,
			command: string,
			payload?: unknown,
		): Promise<T> => {
			if (command === "media_open")
				return {
					width: 2,
					height: 2,
					durationSecs: 1,
					frameRate: 30,
					videoTrackCount: 1,
				} as T;
			if (command === "media_close")
				closed.push((payload as { mediaId: string }).mediaId);
			return null as T;
		},
	);
	const lease = await factory.acquire({
		sessionId: "ordinary",
		platform: "windows",
	});
	await lease.activate();
	const producer = new NativeProducer({
		mediaId: "native-owner",
		path: "fixture.mp4",
	});
	await producer.init(null);
	await lease.deactivate();
	expect(closed).toHaveLength(1);
	await lease.dispose();
	expect(closed).toHaveLength(1);
	setNativeVideoInvokeExecutor(null);
	resumeNativeProducers();
});

test("Worker runtime activation and videoCache pipeline preserve third-party native plugin identity across open, decode, and close", async () => {
	const previousVideoFrame = Reflect.get(globalThis, "VideoFrame");
	class StubVideoFrame {
		readonly displayWidth: number;
		readonly displayHeight: number;
		readonly codedWidth: number;
		readonly codedHeight: number;
		readonly timestamp: number;
		readonly duration = 40_000;
		closed = false;
		constructor(
			_data: BufferSource,
			init: { codedWidth: number; codedHeight: number; timestamp: number },
		) {
			this.displayWidth = init.codedWidth;
			this.displayHeight = init.codedHeight;
			this.codedWidth = init.codedWidth;
			this.codedHeight = init.codedHeight;
			this.timestamp = init.timestamp;
		}
		close(): void {
			this.closed = true;
		}
	}
	if (!previousVideoFrame) {
		Reflect.set(globalThis, "VideoFrame", StubVideoFrame);
	}

	const codecCalls: Array<{
		pluginId: string;
		command: string;
		payload?: unknown;
	}> = [];
	const factories = createRuntimeProviderFactories(
		"linux",
		[
			{
				capability: "runtime.media.codec/v1",
				versions: ["v1"],
				providers: ["org.rimecut.web-codec", "com.acme.vaapi-codec"],
			},
		],
		{
			"com.acme.vaapi-codec": "acme-vaapi-native",
		},
	);
	const thirdPartyCodec = factories.find(
		(f) =>
			f.descriptor.capability === "runtime.media.codec/v1" &&
			f.descriptor.providerId === "com.acme.vaapi-codec",
	);
	if (!thirdPartyCodec) {
		throw new Error("expected third-party codec runtime factory");
	}

	setNativeVideoInvokeExecutor(
		async <T>(
			pluginId: string,
			command: string,
			payload?: unknown,
		): Promise<T> => {
			codecCalls.push({ pluginId, command, payload });
			if (command === "media_open") {
				return {
					width: 2,
					height: 2,
					durationSecs: 2,
					frameRate: 25,
					videoTrackCount: 1,
				} as T;
			}
			if (command === "media_decode_frame") {
				return {
					textureId: "vaapi:tex:12",
					timestampSecs: 0.48,
					durationSecs: 0.04,
					sampleIndex: 12,
				} as T;
			}
			return null as T;
		},
	);
	setWorkerNativeBinaryInvoke(async (_pluginId, command) => {
		if (command === "read-texture-rgba") {
			return new Uint8Array(2 * 2 * 4);
		}
		return new Uint8Array(0);
	});

	const nativeSource = {
		kind: "native-path" as const,
		path: "/media/vaapi-clip.mp4",
	};
	const lease = await thirdPartyCodec.acquire({
		sessionId: "vaapi-worker-session",
		platform: "linux",
	});
	try {
		await lease.activate();
		// Re-project the session's active codec provider as worker-adapter does
		// on openSession / selectProvider / apply: must preserve acme-vaapi-native.
		syncVideoCacheDecodeProvider("com.acme.vaapi-codec");
		videoCache.attach({
			getTimelineVideos: () => [
				{
					mediaId: "vaapi-clip-1",
					source: nativeSource,
					instanceKey: "occ-1",
				},
			],
			subscribe: () => () => {},
		});

		const frame = await videoCache.getExactFrameAt({
			mediaId: "vaapi-clip-1",
			source: nativeSource,
			time: 0.48,
			instanceKey: "worker-session|occ-1",
		});
		expect(frame).not.toBeNull();
		expect(frame?.timestamp).toBeCloseTo(0.48, 5);

		await lease.deactivate();
		await lease.dispose();

		expect(codecCalls[0]?.command).toBe("media_open");
		expect(
			codecCalls.some((call) => call.command === "media_decode_frame"),
		).toBe(true);
		expect(codecCalls.at(-1)?.command).toBe("media_close");
		expect(
			codecCalls.every((call) => call.pluginId === "acme-vaapi-native"),
		).toBe(true);
		expect(codecCalls.some((call) => call.pluginId === "native-codec")).toBe(
			false,
		);
	} finally {
		videoCache.clearAll();
		videoCache.attach({
			getTimelineVideos: () => [],
			subscribe: () => () => {},
		});
		setNativeVideoInvokeExecutor(null);
		setWorkerNativeBinaryInvoke(null);
		setActiveNativeVideoPluginId("native-codec");
		clearCodecProviderPluginIds();
		setVideoCacheDecodeBackend(null);
		resumeNativeProducers();
		if (!previousVideoFrame) {
			Reflect.deleteProperty(globalThis, "VideoFrame");
		}
	}
});
