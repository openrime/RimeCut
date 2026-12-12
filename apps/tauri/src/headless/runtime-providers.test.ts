import { expect, test } from "bun:test";
import { createRuntimeProviderFactories } from "./runtime-providers";
import {
	NativeProducer,
	resumeNativeProducers,
	setNativeVideoInvokeExecutor,
} from "../../../web/src/services/video-cache/native-producer";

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
