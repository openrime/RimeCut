import { beforeAll, expect, mock, spyOn, test } from "bun:test";
import { sourceInstanceKey } from "@rimecut/api/plugin";
import { initializeNativeMediaPolicy } from "@rimecut/media-telemetry";
import type { invokeNative } from "../tauri/native-plugin";
import { NativeVideoCache } from "./native-video-cache";
import { decodingSampler } from "@/lib/status-bar/raf-sampler";

// Use the real Rust policy; a module-wide replacement leaks into other suites.
beforeAll(async () => {
	await initializeNativeMediaPolicy();
});

const VIDEO_INFO = {
	width: 4096,
	height: 3072,
	durationSecs: 10,
	frameRate: 25,
	videoTrackCount: 1,
};

/** `media_decode_frame` answer carrying the demux identity of the request. */
function decodedFrame(
	payload: { mediaId: string; timeSecs?: number } | undefined,
	textureId?: string,
): {
	textureId: string;
	timestampSecs: number;
	durationSecs: number | null;
	sampleIndex: number | null;
} {
	const timeSecs = payload?.timeSecs ?? 0;
	return {
		textureId: textureId ?? `video:${payload?.mediaId ?? "texture"}:frame`,
		timestampSecs: timeSecs,
		durationSecs: null,
		sampleIndex: Math.round(timeSecs * VIDEO_INFO.frameRate),
	};
}

function countingCache(): { cache: NativeVideoCache; calls: string[] } {
	const calls: string[] = [];
	const invoke = mock(
		async (
			_plugin: string,
			command: string,
			payload?: { mediaId: string; timeSecs?: number },
		) => {
			calls.push(command);
			if (command === "media_open") return VIDEO_INFO;
			if (command === "media_decode_frame")
				return decodedFrame(payload, "video:texture");
			return undefined;
		},
	);
	const cache = new NativeVideoCache(invoke as unknown as typeof invokeNative);
	return { cache, calls };
}

/**
 * Records the native decoder session every command addresses. The decoder
 * publishes one mutable texture per session, so session identity IS the
 * isolation boundary this cache must respect.
 */
function recordingCache(
	videoInfo = VIDEO_INFO,
	platform: "windows" | "web" = "web",
): {
	cache: NativeVideoCache;
	opens: string[];
	decodes: Array<{ mediaId: string; timeSecs: number }>;
} {
	const opens: string[] = [];
	const decodes: Array<{ mediaId: string; timeSecs: number }> = [];
	const invoke = mock(
		async (
			_plugin: string,
			command: string,
			payload?: { mediaId: string; timeSecs?: number },
		) => {
			if (command === "media_open") {
				opens.push(payload?.mediaId ?? "");
				return videoInfo;
			}
			if (command === "media_decode_frame") {
				if (!payload) throw new Error("media_decode_frame without payload");
				decodes.push(payload);
				return decodedFrame(payload);
			}
			return undefined;
		},
	);
	const cache = new NativeVideoCache(
		invoke as unknown as typeof invokeNative,
		platform,
	);
	return { cache, opens, decodes };
}

const SOURCE = {
	kind: "app-container-path",
	path: "C:/media/clip.mp4",
} as const;

test("Windows seeks retry bounded packet backpressure and return only the target picture", async () => {
	const requests: Array<{
		mediaId: string;
		timeSecs: number;
		exact?: boolean;
	}> = [];
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open") return VIDEO_INFO as never;
		if (command === "media_decode_frame") {
			const payload = args[0] as {
				mediaId: string;
				timeSecs: number;
				exact?: boolean;
			};
			requests.push(payload);
			if (
				payload.timeSecs === 8 &&
				requests.filter((p) => p.timeSecs === 8).length < 3
			)
				throw new Error(
					"native-frame-pending: exact seek is filling the packet ring",
				);
			return decodedFrame(payload) as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(invoke, "windows");
	await cache.getFrameAt({ mediaId: "seek", source: SOURCE, time: 0 });
	cache.cancelPendingSeeks();
	expect(
		(await cache.getFrameAt({ mediaId: "seek", source: SOURCE, time: 8 }))
			?.timestamp,
	).toBe(8);
	expect(requests.filter((p) => p.timeSecs === 8)).toHaveLength(3);
	expect(requests.every((p) => p.exact)).toBe(true);
	cache.setPlaybackActive(true);
	await cache.getFrameAt({ mediaId: "seek", source: SOURCE, time: 8.04 });
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	expect(requests.at(-1)?.exact).toBe(false);
	await cache.releaseAll();
});

test("seek cancellation retires a late publication before admitting another owner decode", async () => {
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const retired: Array<{ id: string; retainImage?: boolean }> = [];
	const requests: number[] = [];
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open") return VIDEO_INFO as never;
		if (command === "media_decode_frame") {
			const payload = args[0] as { mediaId: string; timeSecs: number };
			requests.push(payload.timeSecs);
			if (payload.timeSecs === 0.04) {
				started.resolve();
				await gate.promise;
			}
			return decodedFrame(payload, `slot-${payload.timeSecs}`) as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(
		invoke,
		"windows",
		async (id, retainImage) => {
			retired.push({ id, retainImage });
		},
	);
	await cache.getFrameAt({ mediaId: "seek", source: SOURCE, time: 0 });
	cache.setPlaybackActive(true);
	await cache.getFrameAt({ mediaId: "seek", source: SOURCE, time: 0 });
	await started.promise;
	cache.cancelPendingSeeks();
	cache.setPlaybackActive(false);
	const target = cache.getFrameAt({ mediaId: "seek", source: SOURCE, time: 8 });
	await Promise.resolve();
	expect(requests).toEqual([0, 0.04]);
	gate.resolve();
	expect((await target)?.timestamp).toBe(8);
	expect(retired).toContainEqual({ id: "slot-0.04", retainImage: true });
	expect(cache.getCurrentFrame("seek")?.timestamp).toBe(8);
	await cache.releaseAll();
});

test("native clock frontier uses the owned picture interval and clears on owner release", async () => {
	const { cache } = recordingCache();
	const request = {
		mediaId: "clock-source",
		instanceKey: "preview-owner",
		source: SOURCE,
	};
	expect(
		cache.getHeldFrameSourceSeconds(request.mediaId, request.instanceKey),
	).toBeNull();
	await cache.getFrameAt({ ...request, time: 1 });
	expect(
		cache.getHeldFrameSourceSeconds(request.mediaId, request.instanceKey),
	).toBeCloseTo(1.04, 6);
	expect(
		cache.getHeldFrameSourceSeconds(request.mediaId, "thumbnail-owner"),
	).toBeNull();
	await cache.releaseAll();
	expect(
		cache.getHeldFrameSourceSeconds(request.mediaId, request.instanceKey),
	).toBeNull();
});

test("public ordered stereo capture shares the playback lookahead and retires its clock on cancellation", async () => {
	const { cache, decodes } = recordingCache(
		{ ...VIDEO_INFO, videoTrackCount: 2 },
		"windows",
	);
	const request = {
		mediaId: "stereo",
		instanceKey: "preview-owner",
		source: SOURCE,
	};
	const held = await cache.getFrameAt({ ...request, time: 0 });
	cache.setPlaybackActive(true);
	const ordered = new AbortController();
	const next = await cache.getNextNativePreviewPair(
		request.mediaId,
		request.instanceKey,
		0,
		ordered.signal,
	);
	expect(next?.front.timestamp).toBeCloseTo(0.04, 6);
	expect(next?.rear.timestamp).toBeCloseTo(0.04, 6);
	expect(cache.getCurrentFrame(request.mediaId, request.instanceKey)).toBe(
		held,
	);
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	expect(decodes).toHaveLength(8);
	expect(
		cache.getNativePreviewClock(request.mediaId, request.instanceKey)
			?.readySeconds,
	).toBeCloseTo(0.16, 6);
	expect(
		(await cache.getFrameAt({ ...request, time: 0.04 }))?.timestamp,
	).toBeCloseTo(0.04, 6);
	ordered.abort();
	expect(
		cache.getNativePreviewClock(request.mediaId, request.instanceKey),
	).toBeNull();
	cache.cancelPendingSeeks();
	await cache.releaseAll();
});

test("seek retires unused lookahead while preserving the held output image", async () => {
	const retirements: Array<{ id: string; retainImage?: boolean }> = [];
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open") return VIDEO_INFO as never;
		if (command === "media_decode_frame") {
			const payload = args[0] as { mediaId: string; timeSecs: number };
			return decodedFrame(payload, `slot-${payload.timeSecs}`) as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(
		invoke,
		"windows",
		async (id, retainImage) => {
			retirements.push({ id, retainImage });
		},
	);
	const request = { mediaId: "prefetch-seek", source: SOURCE };
	await cache.getFrameAt({ ...request, time: 0 });
	cache.setPlaybackActive(true);
	await cache.getFrameAt({ ...request, time: 0 });
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	cache.cancelPendingSeeks();
	cache.setPlaybackActive(false);
	expect((await cache.getFrameAt({ ...request, time: 8 }))?.timestamp).toBe(8);
	expect(retirements).toContainEqual({ id: "slot-0.04", retainImage: true });
	expect(retirements).toContainEqual({ id: "slot-0.08", retainImage: true });
	expect(retirements.some((entry) => entry.retainImage !== true)).toBe(false);
	await cache.releaseAll();
	expect(retirements.some((entry) => entry.retainImage !== true)).toBe(true);
});

test("cancelling stereo lookahead drains both eyes before exact decode can start", async () => {
	const retired: string[] = [];
	const rearRetiring = Promise.withResolvers<void>();
	const rearReleased = Promise.withResolvers<void>();
	const requests: number[] = [];
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open")
			return { ...VIDEO_INFO, videoTrackCount: 2 } as never;
		if (command === "media_decode_frame") {
			const payload = args[0] as { mediaId: string; timeSecs: number };
			requests.push(payload.timeSecs);
			return decodedFrame(
				payload,
				`${payload.mediaId}:${payload.timeSecs}`,
			) as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(invoke, "windows", async (id, retain) => {
		if (retain) {
			retired.push(id);
			if (id.endsWith(":rear:0.04")) {
				rearRetiring.resolve();
				await rearReleased.promise;
			}
		}
	});
	try {
		await cache.getFrameAt({
			mediaId: "cancel-stereo",
			source: SOURCE,
			time: 0,
		});
		cache.setPlaybackActive(true);
		await cache.getFrameAt({
			mediaId: "cancel-stereo",
			source: SOURCE,
			time: 0,
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		cache.cancelPendingSeeks();
		cache.setPlaybackActive(false);
		const seek = cache.getFrameAt({
			mediaId: "cancel-stereo",
			source: SOURCE,
			time: 8,
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(retired.length).toBeGreaterThanOrEqual(2);
		expect(retired.length % 2).toBe(0);
		await rearRetiring.promise;
		expect(requests.slice(0, 4)).toEqual([0, 0, 0.04, 0.04]);
		rearReleased.resolve();
		expect((await seek)?.sampleIndex).toBe(200);
		expect(requests.slice(-2)).toEqual([8, 8]);
	} finally {
		rearReleased.resolve();
		await cache.releaseAll();
	}
});

test("native clock keeps scheduling until its own final picture reaches source end", async () => {
	const { cache } = recordingCache();
	const request = {
		mediaId: "eos-source",
		instanceKey: "preview-owner",
		source: SOURCE,
	};
	expect(cache.isPipelineEos(request.mediaId, request.instanceKey)).toBe(false);
	await cache.getFrameAt({ ...request, time: 9.92 });
	expect(cache.isPipelineEos(request.mediaId, request.instanceKey)).toBe(false);
	await cache.getFrameAt({ ...request, time: 9.96 });
	expect(cache.isPipelineEos(request.mediaId, request.instanceKey)).toBe(true);
	expect(cache.isPipelineEos(request.mediaId, "capture-owner")).toBe(false);
	await cache.releaseAll();
	expect(cache.isPipelineEos(request.mediaId, request.instanceKey)).toBe(false);
});

test("playback fills a bounded stereo queue without presentation feedback", async () => {
	const { cache, decodes } = recordingCache(
		{ ...VIDEO_INFO, videoTrackCount: 2 },
		"windows",
	);
	cache.setPlaybackActive(false);
	const request = {
		mediaId: "prefetch-source",
		source: SOURCE,
		instanceKey: "preview",
	};
	const first = await cache.getFrameAt({ ...request, time: 0 });
	expect(first).not.toBeNull();
	cache.setPlaybackActive(true);
	expect(await cache.getFrameAt({ ...request, time: 0 })).toBe(first);
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	expect(decodes).toHaveLength(8);
	expect(
		cache.getCurrentFrame(request.mediaId, request.instanceKey)?.timestamp,
	).toBe(0);
	expect(
		cache.getHeldFrameSourceSeconds(request.mediaId, request.instanceKey),
	).toBeCloseTo(0.16, 6);
	expect(decodes).toHaveLength(8);
	const next = await cache.getFrameAt({ ...request, time: 0.04 });
	expect(next?.timestamp).toBe(0.04);
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	expect(decodes).toHaveLength(10);
	expect(
		cache.getHeldFrameSourceSeconds(request.mediaId, request.instanceKey),
	).toBeCloseTo(0.2, 6);
	cache.setPlaybackActive(false);
	expect(
		cache.getHeldFrameSourceSeconds(request.mediaId, request.instanceKey),
	).toBeCloseTo(0.08, 6);
	await cache.releaseAll();
});

test.each([
	[30, 0],
	[60, 0],
	[100, 0],
	[120, 0],
	[100, 2],
])("playback drains expired stereo lookahead at %i fps from sample %i", async (frameRate, firstSample) => {
	const samples = new Map<string, number>();
	const retired: string[] = [];
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open")
			return { ...VIDEO_INFO, frameRate, videoTrackCount: 2 } as never;
		if (command === "media_decode_frame") {
			const payload = args[0] as {
				mediaId: string;
				timeSecs: number;
				sequential?: boolean;
			};
			const sample = payload.sequential
				? (samples.get(payload.mediaId) ?? 0) + 1
				: Math.round(payload.timeSecs * frameRate);
			samples.set(payload.mediaId, sample);
			return {
				textureId: `${payload.mediaId}:sample-${sample}`,
				timestampSecs: sample / frameRate,
				durationSecs: 1 / frameRate,
				sampleIndex: sample,
			} as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(invoke, "windows", async (id, retain) => {
		if (retain) retired.push(id);
	});
	const request = { mediaId: "expired-stereo", source: SOURCE };
	try {
		await cache.getFrameAt({ ...request, time: firstSample / frameRate });
		cache.setPlaybackActive(true);
		await cache.getFrameAt({ ...request, time: firstSample / frameRate });
		await new Promise((resolve) => setTimeout(resolve, 0));
		let frontier = cache.getHeldFrameSourceSeconds(request.mediaId);
		expect(frontier).toBeCloseTo((firstSample + 4) / frameRate, 6);
		// A delayed display tick can land exactly beyond all three queued
		// intervals. Repeating that frontier must not pin a full stale FIFO.
		for (let iteration = 0; iteration < 4; iteration++) {
			if (frontier === null) throw new Error("missing playback frontier");
			// Playback transports the frontier through integer Rust ticks.
			await cache.getFrameAt({
				...request,
				time: Math.round(frontier * 120_000) / 120_000,
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			const next = cache.getHeldFrameSourceSeconds(request.mediaId);
			expect(next).not.toBeNull();
			expect(next ?? 0).toBeGreaterThan(frontier);
			frontier = next;
		}
		// Both eyes of skipped outputs retire together.
		for (const sample of [firstSample + 1, firstSample + 2])
			expect(
				retired.filter((id) => id.endsWith(`:sample-${sample}`)),
			).toHaveLength(2);
	} finally {
		await cache.releaseAll();
	}
});

test("native decode overlaps publication with one bounded successor pair", async () => {
	const requests: number[] = [];
	let conversions = 0;
	const publication = Promise.withResolvers<void>();
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open")
			return { ...VIDEO_INFO, videoTrackCount: 2 } as never;
		if (command === "media_decode_frame") {
			const payload = args[0] as { mediaId: string; timeSecs: number };
			requests.push(payload.timeSecs);
			return decodedFrame(
				payload,
				`${payload.mediaId}:${payload.timeSecs}`,
			) as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(
		invoke,
		"windows",
		async () => {},
		async () => {
			conversions++;
			if (conversions > 1) await publication.promise;
		},
	);
	try {
		const request = { mediaId: "publication-gate", source: SOURCE };
		await cache.getFrameAt({ ...request, time: 0 });
		cache.setPlaybackActive(true);
		await cache.getFrameAt({ ...request, time: 0 });
		await new Promise((resolve) => setTimeout(resolve, 0));
		// Pair 2 can decode while pair 1's conversion IPC is pending. It cannot
		// be consumed or start pair 3 until pair 1 has been published.
		expect(requests).toEqual([0, 0, 0.04, 0.04, 0.08, 0.08]);
		expect(conversions).toBe(2);
		expect(cache.getCurrentFrame(request.mediaId)?.timestamp).toBe(0);
		expect(cache.getHeldFrameSourceSeconds(request.mediaId)).toBeCloseTo(0.04);
		publication.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(requests).toEqual([0, 0, 0.04, 0.04, 0.08, 0.08, 0.12, 0.12]);
	} finally {
		publication.resolve();
		await cache.releaseAll();
	}
});

test("ordered capture returns a published head while its successor is still decoding", async () => {
	const successor = Promise.withResolvers<void>();
	const successorStarted = Promise.withResolvers<void>();
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open")
			return { ...VIDEO_INFO, videoTrackCount: 2 } as never;
		if (command === "media_decode_frame") {
			const payload = args[0] as { mediaId: string; timeSecs: number };
			if (payload.timeSecs === 0.08) {
				successorStarted.resolve();
				await successor.promise;
			}
			return decodedFrame(
				payload,
				`${payload.mediaId}:${payload.timeSecs}`,
			) as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(invoke, "windows");
	const request = {
		mediaId: "ordered-pipeline",
		instanceKey: "preview",
		source: SOURCE,
	};
	try {
		await cache.getFrameAt({ ...request, time: 0 });
		cache.setPlaybackActive(true);
		const next = cache.getNextNativePreviewPair(
			request.mediaId,
			request.instanceKey,
			0,
		);
		await successorStarted.promise;
		const result = await Promise.race([
			next,
			new Promise<null>((resolve) => setTimeout(() => resolve(null), 50)),
		]);
		expect(result?.front.timestamp).toBeCloseTo(0.04);
		expect(result?.rear.timestamp).toBeCloseTo(0.04);
		expect(cache.hasPendingSeek()).toBe(true);
	} finally {
		successor.resolve();
		await cache.releaseAll();
	}
});

test("a one-pair GPU budget does not admit a successor behind publication", async () => {
	const publication = Promise.withResolvers<void>();
	const requests: number[] = [];
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open")
			return {
				...VIDEO_INFO,
				width: 8192,
				height: 8192,
				videoTrackCount: 2,
			} as never;
		if (command === "media_decode_frame") {
			const payload = args[0] as { mediaId: string; timeSecs: number };
			requests.push(payload.timeSecs);
			return decodedFrame(payload) as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(
		invoke,
		"windows",
		async () => {},
		async (frame) => {
			if (frame.timestamp > 0) await publication.promise;
		},
	);
	try {
		const request = { mediaId: "budget", source: SOURCE };
		await cache.getFrameAt({ ...request, time: 0 });
		cache.setPlaybackActive(true);
		await cache.getFrameAt({ ...request, time: 0 });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(requests).toEqual([0, 0, 0.04, 0.04]);
		publication.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(requests).toEqual([0, 0, 0.04, 0.04]);
	} finally {
		publication.resolve();
		await cache.releaseAll();
	}
});

test.each([
	"pause",
	"seek",
	"release",
	"publication failure",
] as const)("%s drains publishing and decoded successor eyes before reusing the owner", async (action) => {
	const publication = Promise.withResolvers<void>();
	const successor = Promise.withResolvers<void>();
	const rearRetirement = Promise.withResolvers<void>();
	const events: string[] = [];
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open")
			return { ...VIDEO_INFO, videoTrackCount: 2 } as never;
		const payload = args[0] as { mediaId: string; timeSecs: number };
		if (command === "media_decode_frame") {
			events.push(`decode:${payload.timeSecs}`);
			if (payload.timeSecs === 0.08 && payload.mediaId.endsWith(":rear"))
				await successor.promise;
			return decodedFrame(
				payload,
				`${payload.mediaId}:${payload.timeSecs}`,
			) as never;
		}
		if (command === "media_close") events.push("close");
		return undefined as never;
	};
	const cache = new NativeVideoCache(
		invoke,
		"windows",
		async (id, retain) => {
			if (!retain) return;
			events.push(`retire:${id}`);
			if (id.endsWith(":rear:0.08")) await rearRetirement.promise;
		},
		async (frame) => {
			if (frame.timestamp === 0.04) await publication.promise;
		},
	);
	const errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		const request = { mediaId: "drain", source: SOURCE };
		await cache.getFrameAt({ ...request, time: 0 });
		cache.setPlaybackActive(true);
		await cache.getFrameAt({ ...request, time: 0 });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(events.filter((e) => e.startsWith("decode:"))).toHaveLength(6);
		let completion: Promise<unknown>;
		if (action === "release") completion = cache.releaseAll();
		else {
			if (action === "seek") cache.cancelPendingSeeks();
			if (action === "publication failure") {
				publication.reject(new Error("conversion rejected"));
				await new Promise((resolve) => setTimeout(resolve, 0));
			}
			cache.setPlaybackActive(false);
			completion = cache.getFrameAt({ ...request, time: 8 });
		}
		publication.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(events).not.toContain("decode:8");
		expect(events).not.toContain("close");
		successor.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(events.filter((e) => e.startsWith("retire:")).length).toBe(4);
		expect(events).not.toContain("decode:8");
		expect(events).not.toContain("close");
		rearRetirement.resolve();
		await completion;
		if (action !== "release")
			expect(cache.getCurrentFrame("drain")?.timestamp).toBe(8);
		else expect(events.slice(-2)).toEqual(["close", "close"]);
		if (action === "publication failure")
			expect(errors).toHaveBeenCalledTimes(1);
	} finally {
		publication.resolve();
		successor.resolve();
		rearRetirement.resolve();
		await cache.releaseAll();
		errors.mockRestore();
	}
});

test("a repeated lookahead picture retires its unused publication before the next decode", async () => {
	const retired: string[] = [];
	let blocked = true;
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open") return VIDEO_INFO as never;
		if (command === "media_decode_frame") {
			const payload = args[0] as { mediaId: string; timeSecs: number };
			const timeSecs = payload.timeSecs > 0 && blocked ? 0 : payload.timeSecs;
			return decodedFrame(
				{ ...payload, timeSecs },
				payload.timeSecs > 0 ? "lookahead-output" : "held-output",
			) as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(invoke, "windows", async (id) => {
		retired.push(id);
	});
	try {
		const request = { mediaId: "lookahead", source: SOURCE };
		const initial = await cache.getFrameAt({ ...request, time: 0 });
		cache.setPlaybackActive(true);
		await cache.getFrameAt({ ...request, time: 0 });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(cache.getCurrentFrame("lookahead")).toBe(initial);
		expect(retired).toEqual(["lookahead-output"]);
		blocked = false;
		await cache.getFrameAt({ ...request, time: 0 });
		await new Promise((resolve) => setTimeout(resolve, 0));
		const next = await cache.getFrameAt({ ...request, time: 0.04 });
		expect(next?.timestamp).toBe(0.04);
	} finally {
		await cache.releaseAll();
	}
});

/** Paintable RGBA thumbnail buffer for `paintNativeThumbnail`. */
test("owner release retires both GPU outputs before closing its decoder", async () => {
	const events: string[] = [];
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open") return VIDEO_INFO as never;
		if (command === "media_decode_frame")
			return decodedFrame(
				args[0] as { mediaId: string; timeSecs?: number },
			) as never;
		if (command === "media_close") events.push("decoder-close");
		return undefined as never;
	};
	const cache = new NativeVideoCache(invoke, "windows", async (id) => {
		events.push(id);
	});
	await cache.getFrameAt({
		mediaId: "owned",
		source: SOURCE,
		instanceKey: "preview",
		time: 0,
	});
	await cache.releaseAll();
	expect(events).toHaveLength(7);
	expect(events[0]).toEndWith(":frame");
	expect(events[1]).toEndWith(":frame:0");
	expect(events[2]).toEndWith(":frame:1");
	expect(events[3]).toEndWith(":frame:2");
	expect(events[4]).toEndWith(":frame:3");
	expect(events[5]).toEndWith(":frame:4");
	expect(events[6]).toBe("decoder-close");
});

test("a failed GPU slot retirement still drains and closes the decoder", async () => {
	const events: string[] = [];
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open") return VIDEO_INFO as never;
		if (command === "media_decode_frame")
			return decodedFrame(
				args[0] as { mediaId: string; timeSecs?: number },
			) as never;
		if (command === "media_close") events.push("close");
		return undefined as never;
	};
	const cache = new NativeVideoCache(invoke, "windows", async (id) => {
		events.push(id);
		if (id.endsWith(":frame:0"))
			throw new Error("host GPU session already retired");
	});
	const warning = spyOn(console, "warn").mockImplementation(() => {});
	try {
		await cache.getFrameAt({ mediaId: "retired", source: SOURCE, time: 0 });
		await cache.releaseAll();
		expect(events).toHaveLength(7);
		expect(events.at(-1)).toBe("close");
		expect(warning).toHaveBeenCalledTimes(1);
	} finally {
		warning.mockRestore();
	}
});

/** Paintable RGBA thumbnail buffer for `paintNativeThumbnail`. */
function thumbnailBytes(
	width: number,
	height: number,
	timestampSecs: number,
	pixel: readonly [number, number, number, number],
): Uint8Array {
	const bytes = new Uint8Array(16 + width * height * 4);
	const view = new DataView(bytes.buffer);
	view.setUint32(0, width, true);
	view.setUint32(4, height, true);
	view.setFloat64(8, timestampSecs, true);
	for (let index = 0; index < width * height; index += 1) {
		bytes.set(pixel, 16 + index * 4);
	}
	return bytes;
}

/** `paintNativeThumbnail` needs a canvas factory and `ImageData`. */
function installThumbnailCanvas(): () => void {
	const originalDocument = Object.getOwnPropertyDescriptor(
		globalThis,
		"document",
	);
	const originalImageData = Object.getOwnPropertyDescriptor(
		globalThis,
		"ImageData",
	);
	class TestImageData {
		constructor(
			readonly data: Uint8ClampedArray,
			readonly width: number,
			readonly height: number,
		) {}
	}
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: {
			createElement: () => ({
				width: 0,
				height: 0,
				getContext: () => ({ putImageData: () => undefined }),
			}),
		},
	});
	Object.defineProperty(globalThis, "ImageData", {
		configurable: true,
		value: TestImageData,
	});
	return () => {
		if (originalDocument) {
			Object.defineProperty(globalThis, "document", originalDocument);
		} else {
			Reflect.deleteProperty(globalThis, "document");
		}
		if (originalImageData) {
			Object.defineProperty(globalThis, "ImageData", originalImageData);
		} else {
			Reflect.deleteProperty(globalThis, "ImageData");
		}
	};
}

/**
 * Exact-capture harness: dual-track media, per-track thumbnails, and native
 * closes that the test can hold open to prove the release awaits them.
 */
function exactCache({
	rearFails = () => false,
	closeGate,
	thumbnailTimestamp = (time: number) => time,
}: {
	rearFails?: () => boolean;
	closeGate?: () => Promise<void>;
	thumbnailTimestamp?: (time: number, rear: boolean) => number;
} = {}) {
	const opens: string[] = [];
	const thumbnails: string[] = [];
	const invoke = mock(
		async (
			_plugin: string,
			command: string,
			payload?: { mediaId: string; timeSecs?: number },
		) => {
			if (command === "media_open") {
				opens.push(payload?.mediaId ?? "");
				return { ...VIDEO_INFO, videoTrackCount: 2 };
			}
			if (command === "media_decode_frame")
				return decodedFrame(payload, "video:texture");
			if (command === "media_thumbnail") {
				if (!payload) throw new Error("media_thumbnail without payload");
				thumbnails.push(payload.mediaId);
				if (rearFails() && payload.mediaId.endsWith(":rear"))
					throw new Error("rear thumbnail unavailable");
				return thumbnailBytes(
					2,
					1,
					thumbnailTimestamp(
						payload.timeSecs ?? 0,
						payload.mediaId.endsWith(":rear"),
					),
					[1, 2, 3, 255],
				);
			}
			if (command === "media_close") {
				await closeGate?.();
				return undefined;
			}
			return undefined;
		},
	);
	const cache = new NativeVideoCache(invoke as unknown as typeof invokeNative);
	return { cache, opens, thumbnails };
}

test("consecutive frame requests reuse one native session", async () => {
	const { cache, calls } = countingCache();

	await cache.getFrameAt({ mediaId: "asset-1", source: SOURCE, time: 0 });
	await cache.getFrameAt({ mediaId: "asset-1", source: SOURCE, time: 0.04 });
	await cache.getFrameAt({ mediaId: "asset-1", source: SOURCE, time: 0.08 });

	expect(calls.filter((command) => command === "media_open")).toHaveLength(1);
	expect(calls.filter((command) => command === "media_close")).toHaveLength(0);
});

test("Windows playback returns the held native frame while one newer decode is pending", async () => {
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const calls: number[] = [];
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open") return VIDEO_INFO as never;
		if (command === "media_decode_frame") {
			const payload = args[0] as { mediaId: string; timeSecs: number };
			calls.push(payload.timeSecs);
			if (payload.timeSecs > 0) {
				started.resolve();
				await gate.promise;
			}
			return decodedFrame(payload) as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(invoke, "windows");
	const request = { mediaId: "playback", source: SOURCE };
	try {
		await cache.getFrameAt({ ...request, time: 0 });
		cache.setPlaybackActive(true);
		let resolved = false;
		const pending = cache.getFrameAt({ ...request, time: 1 }).then((frame) => {
			resolved = true;
			return frame;
		});
		await started.promise;
		for (let tick = 0; tick < 12; tick++) await Promise.resolve();
		expect(resolved).toBe(true);
		const held = await pending;
		expect(held?.timestamp).toBe(0);
		for (let tick = 0; tick < 10; tick++)
			expect((await cache.getFrameAt({ ...request, time: 1 }))?.timestamp).toBe(
				0,
			);
		expect(calls).toEqual([0, 1]);
	} finally {
		gate.resolve();
		await cache.releaseAll();
	}
});

test("Windows dual playback retries only the backpressured eye while retaining the fast output", async () => {
	const retired: string[] = [];
	const slowStarted = Promise.withResolvers<void>();
	const slowReady = Promise.withResolvers<void>();
	let rearAttempts = 0;
	let frontAttempts = 0;
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open")
			return { ...VIDEO_INFO, videoTrackCount: 2 } as never;
		if (command === "media_decode_frame") {
			const payload = args[0] as {
				mediaId: string;
				timeSecs: number;
				sequential?: boolean;
				exact?: boolean;
			};
			const rear = payload.mediaId.endsWith(":rear");
			if (payload.timeSecs > 0) {
				expect(payload.sequential).toBe(true);
				expect(payload.exact).toBe(false);
				if (rear) {
					rearAttempts++;
					if (rearAttempts === 1) {
						slowStarted.resolve();
						throw new Error(
							"native-frame-pending: compressed submission ring is full",
						);
					}
					await slowReady.promise;
				} else frontAttempts++;
			}
			const timeSecs = payload.timeSecs;
			return {
				...decodedFrame({ ...payload, timeSecs }),
				durationSecs: 0.04,
				textureId: `video:${payload.mediaId}:frame:${timeSecs > 0 ? 1 : 0}`,
			} as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(invoke, "windows", async (id) => {
		retired.push(id);
	});
	const request = { mediaId: "stereo", source: SOURCE };
	try {
		const initial = await cache.getFrameAt({ ...request, time: 0 });
		cache.setPlaybackActive(true);
		await cache.getFrameAt({ ...request, time: 0.04 });
		await slowStarted.promise;
		expect(cache.getCurrentFrame("stereo")).toBe(initial);
		expect(
			cache.getDualFrameAtSync({ mediaId: "stereo", time: 0 })?.timestamp,
		).toBe(0);
		expect(retired).toHaveLength(0);
		slowReady.resolve();
		for (let turn = 0; turn < 20 && cache.hasPendingSeek(); turn++)
			await new Promise((resolve) => setTimeout(resolve, 1));
		await cache.getFrameAt({ ...request, time: 0.04 });
		const next = cache.getCurrentFrame("stereo");
		expect(next?.timestamp).toBe(0.04);
		expect(next?.pairedRear?.timestamp).toBe(0.04);
		expect(frontAttempts).toBeGreaterThan(1);
		expect(rearAttempts).toBe(frontAttempts + 1);
	} finally {
		slowReady.resolve();
		await cache.releaseAll();
	}
});

test("Windows stereo consumes output order without comparing eye timestamps or seeking to catch up", async () => {
	let asymmetric = false;
	let retirements = 0;
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open")
			return { ...VIDEO_INFO, videoTrackCount: 2 } as never;
		if (command === "media_decode_frame") {
			const payload = args[0] as {
				mediaId: string;
				timeSecs: number;
				exact?: boolean;
				sequential?: boolean;
			};
			if (asymmetric) {
				expect(payload.sequential).toBe(true);
				expect(payload.exact).toBe(false);
			}
			const timeSecs =
				asymmetric && payload.mediaId.endsWith(":rear")
					? payload.timeSecs + 0.003
					: payload.timeSecs;
			return {
				...decodedFrame({ ...payload, timeSecs }),
				durationSecs: 0.04,
				textureId: `video:${payload.mediaId}:frame:${Math.round(timeSecs * 25) % 2}`,
			} as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(invoke, "windows", async () => {
		retirements++;
	});
	const request = { mediaId: "asymmetric-stereo", source: SOURCE };
	try {
		const initial = await cache.getFrameAt({ ...request, time: 0 });
		cache.setPlaybackActive(true);
		asymmetric = true;
		for (let attempt = 0; attempt < 4; attempt++) {
			await cache.getFrameAt({ ...request, time: 0.04 });
			await new Promise((resolve) => setTimeout(resolve, 0));
			if (cache.getCurrentFrame(request.mediaId) !== initial) break;
		}
		const next = cache.getCurrentFrame(request.mediaId);
		expect(next?.timestamp).toBe(0.04);
		expect(next?.pairedRear?.timestamp).toBeCloseTo(0.043, 6);
		expect(retirements).toBe(0);
	} finally {
		await cache.releaseAll();
	}
});

test("sequential stereo lookahead retains the next ordinal even when PTS repeats", async () => {
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open")
			return { ...VIDEO_INFO, videoTrackCount: 2 } as never;
		if (command === "media_decode_frame") {
			const payload = args[0] as { mediaId: string; sequential?: boolean };
			const sample = payload.sequential ? 1 : 0;
			return {
				textureId: `video:${payload.mediaId}:frame:${sample}`,
				timestampSecs: 0,
				durationSecs: 0.04,
				sampleIndex: sample,
			} as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(invoke, "windows");
	try {
		await cache.getFrameAt({ mediaId: "equal-pts", source: SOURCE, time: 0 });
		cache.setPlaybackActive(true);
		const next = await cache.getNextNativePreviewPair(
			"equal-pts",
			"equal-pts",
			0,
		);
		expect(next?.front.sampleIndex).toBe(1);
		expect(next?.rear.sampleIndex).toBe(1);
		const displayed = await cache.getFrameAt({
			mediaId: "equal-pts",
			source: SOURCE,
			time: 0,
		});
		expect(displayed?.sampleIndex).toBe(1);
	} finally {
		await cache.releaseAll();
	}
});

test("cold Windows playback stays nonblocking without allocating a pixel placeholder", async () => {
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open") return VIDEO_INFO as never;
		if (command === "media_decode_frame") {
			started.resolve();
			await gate.promise;
			return decodedFrame(
				args[0] as { mediaId: string; timeSecs: number },
			) as never;
		}
		return undefined as never;
	};
	const cache = new NativeVideoCache(invoke, "windows");
	cache.setPlaybackActive(true);
	try {
		let resolved = false;
		const request = cache
			.getFrameAt({ mediaId: "cold", source: SOURCE, time: 0 })
			.then((frame) => {
				resolved = true;
				return frame;
			});
		await started.promise;
		for (let tick = 0; tick < 12; tick++) await Promise.resolve();
		expect(resolved).toBe(true);
		expect(await request).toBeNull();
		expect(cache.getStats().cachedFrames).toBe(0);
	} finally {
		gate.resolve();
		await cache.releaseAll();
	}
});

test("a changed source identity reopens and closes the previous session", async () => {
	const { cache, calls } = countingCache();

	await cache.getFrameAt({ mediaId: "asset-1", source: SOURCE, time: 0 });
	await cache.getFrameAt({
		mediaId: "asset-1",
		source: { kind: "app-container-path", path: "C:/media/other.mp4" },
		time: 0,
	});

	expect(calls.filter((command) => command === "media_open")).toHaveLength(2);
	expect(calls.filter((command) => command === "media_close")).toHaveLength(1);
});

test("each decoder owner tuple opens its own native session for one occurrence", async () => {
	const { cache, opens } = recordingCache();
	const timeline = sourceInstanceKey("", "main/clip");
	const capture = sourceInstanceKey("__scene:9:", "main/clip");

	await cache.getFrameAt({
		mediaId: "asset-1",
		source: SOURCE,
		time: 0,
		instanceKey: timeline,
	});
	// A capture surface asks for the same occurrence at another tick.
	await cache.getFrameAt({
		mediaId: "asset-1",
		source: SOURCE,
		time: 5,
		instanceKey: capture,
	});

	expect(opens).toHaveLength(2);
	expect(new Set(opens).size).toBe(2);
	for (const sessionId of opens) {
		expect(sessionId).toContain("asset-1::");
	}
	// The front read resolves the session its writer used instead of whichever
	// session last wrote the bare mediaId key.
	const timelineFrame = cache.getCurrentFrame("asset-1", timeline);
	const captureFrame = cache.getCurrentFrame("asset-1", capture);
	if (!timelineFrame || !captureFrame) throw new Error("sessions not filled");
	expect(timelineFrame.textureId).not.toBe(captureFrame.textureId);
	expect(cache.getCurrentFrame("asset-1")).toBeNull();
});

test("warmup targets the requested media time on cold and existing owner sessions", async () => {
	const { cache, decodes, opens } = recordingCache();
	const request = {
		mediaId: "asset-1",
		source: SOURCE,
		instanceKey: sourceInstanceKey("preview", "main/clip"),
	};
	expect(await cache.warmUp({ ...request, time: 3 })).toBe(true);
	expect(
		cache.getCurrentFrame(request.mediaId, request.instanceKey)?.timestamp,
	).toBe(3);
	expect(await cache.warmUp({ ...request, time: 5 })).toBe(true);
	expect(
		cache.getCurrentFrame(request.mediaId, request.instanceKey)?.timestamp,
	).toBe(5);
	expect(opens).toHaveLength(1);
	expect(decodes.map((decode) => decode.timeSecs)).toEqual([3, 5]);
	expect(await cache.warmUp({ ...request, time: Number.NaN })).toBe(false);
	await cache.releaseAll();
});

test("warmup reports a miss instead of accepting a stale decoded picture", async () => {
	const invoke = mock(async (_plugin: string, command: string) => {
		if (command === "media_open") return VIDEO_INFO;
		if (command === "media_decode_frame")
			return decodedFrame({ mediaId: "asset-1", timeSecs: 0 });
		return undefined;
	});
	const cache = new NativeVideoCache(invoke as unknown as typeof invokeNative);
	expect(
		await cache.warmUp({ mediaId: "asset-1", source: SOURCE, time: 3 }),
	).toBe(false);
	await cache.releaseAll();
});

test("stereo analysis enables luma for both owners and disables it on mode change", async () => {
	const sequence: string[] = [];
	const invoke: typeof invokeNative = async (_plugin, command, ...args) => {
		if (command === "media_open")
			return { ...VIDEO_INFO, videoTrackCount: 2 } as never;
		if (command === "media_decode_frame") {
			const request = args[0] as { mediaId: string; timeSecs: number };
			sequence.push(request.mediaId);
			return decodedFrame(request) as never;
		}
		return undefined as never;
	};
	const setLuma = mock(async (ids: readonly string[], enabled: boolean) => {
		sequence.push(enabled ? "enable" : "disable", ...ids);
		return true;
	});
	const cache = new NativeVideoCache(
		invoke,
		"windows",
		undefined,
		undefined,
		setLuma,
	);
	const request = {
		mediaId: "x5",
		source: SOURCE,
		time: 0,
		analysisLuma: true,
	};
	expect(await cache.warmUp(request)).toBe(true);
	expect(await cache.getFrameAt(request)).not.toBeNull();
	expect(sequence).toEqual([
		"enable",
		"x5@1",
		"x5@1:rear",
		"x5@1",
		"x5@1:rear",
	]);
	await cache.getFrameAt({ ...request, time: 1 });
	expect(setLuma).toHaveBeenCalledTimes(1);
	await cache.getFrameAt({ ...request, analysisLuma: false });
	expect(setLuma).toHaveBeenLastCalledWith(["x5@1", "x5@1:rear"], false);
	await cache.releaseAll();
});

test("a rear request decodes from the owner session the front sample used", async () => {
	const { cache, decodes } = recordingCache({
		...VIDEO_INFO,
		videoTrackCount: 2,
	});
	const ownerA = sourceInstanceKey("__scene:1:", "main/clip");
	const ownerB = sourceInstanceKey("__scene:2:", "main/clip");

	await cache.getFrameAt({
		mediaId: "asset-1",
		source: SOURCE,
		time: 0,
		instanceKey: ownerA,
	});
	const rearA = cache.getDualFrameAtSync({
		mediaId: "asset-1",
		time: 0,
		instanceKey: ownerA,
	});
	if (!rearA) throw new Error("owner A rear missing");
	// Owner B has decoded nothing yet; its rear must not be borrowed from A.
	expect(
		cache.getDualFrameAtSync({
			mediaId: "asset-1",
			time: 0,
			instanceKey: ownerB,
		}),
	).toBeNull();

	await cache.getFrameAt({
		mediaId: "asset-1",
		source: SOURCE,
		time: 0,
		instanceKey: ownerB,
	});
	const rearB = cache.getDualFrameAtSync({
		mediaId: "asset-1",
		time: 0,
		instanceKey: ownerB,
	});
	if (!rearB) throw new Error("owner B rear missing");
	expect(rearB.textureId).not.toBe(rearA.textureId);
	// Every rear decode addressed a session that embeds its owner tuple.
	for (const decode of decodes) {
		expect(decode.mediaId).toContain("asset-1::__scene:");
	}
});

test("dual lookup validates the front tick without decoding or borrowing another session", async () => {
	const { cache, decodes } = recordingCache({
		...VIDEO_INFO,
		videoTrackCount: 2,
	});
	const instanceKey = sourceInstanceKey("preview", "main/clip");
	const request = { mediaId: "asset-1", time: 1, instanceKey };
	await cache.getFrameAt({ ...request, source: SOURCE });
	const decodeCount = decodes.length;
	const rear = cache.getDualFrameAtSync(request);
	if (!rear) throw new Error("decoded pair missing");

	// A decoded picture covers its actual left-inclusive/right-exclusive interval.
	expect(cache.getDualFrameAtSync({ ...request, time: 1.019 })).toBe(rear);
	expect(cache.getDualFrameAtSync({ ...request, time: 1.039 })).toBe(rear);
	expect(cache.getDualFrameAtSync({ ...request, time: 1.04 })).toBeNull();
	expect(
		cache.getDualFrameAtSync({ ...request, mediaId: "missing" }),
	).toBeNull();
	expect(
		cache.getDualFrameAtSync({ ...request, instanceKey: undefined }),
	).toBeNull();
	expect(decodes).toHaveLength(decodeCount);

	await cache.releaseAll();
	expect(cache.getDualFrameAtSync(request)).toBeNull();
});

test("exact capture publishes the owned front+rear pair at one tick", async () => {
	const restoreCanvas = installThumbnailCanvas();
	const { cache, opens, thumbnails } = exactCache({
		thumbnailTimestamp: (_time, rear) => (rear ? 0.96 : 1.01),
	});
	const capture = sourceInstanceKey("__scene:4:", "main/clip");
	try {
		const front = await cache.getExactFrameAt({
			mediaId: "asset-1",
			source: SOURCE,
			time: 1,
			instanceKey: capture,
		});
		if (!front) throw new Error("exact front frame missing");
		expect(front.timestamp).toBe(1.01);
		expect(front.pairedRear?.timestamp).toBe(0.96);
		expect(cache.getCurrentFrame("asset-1", capture)).toBe(front);
		// Owned session only; the timeline decoder was never opened for this call.
		expect(opens).toHaveLength(1);
		expect(opens[0]).toContain("__scene:4:|main/clip");
		// Both tracks were decoded from that owned session at the same tick.
		expect(thumbnails).toHaveLength(2);
		// The scoped facade the plugin now uses resolves the rear pair too.
		const rear = cache.getDualFrameAtSync({
			mediaId: "asset-1",
			time: 1,
			instanceKey: capture,
		});
		if (!rear) throw new Error("exact rear pair missing");
		expect(front.pairedRear).toBe(rear);
		expect(rear.timestamp).toBe(0.96);
		// Representative geometry is the decoded thumbnail's own size.
		expect(rear).toMatchObject({ kind: "external", width: 2, height: 1 });
		expect(cache.getCurrentFrame("asset-1", capture)?.timestamp).toBe(
			front.timestamp,
		);
		// No timeline session was created or touched.
		expect(cache.getCurrentFrame("asset-1")).toBeNull();
	} finally {
		restoreCanvas();
	}
});

test("a failed rear thumbnail withdraws the old pair instead of mixing ticks", async () => {
	const restoreCanvas = installThumbnailCanvas();
	const capture = sourceInstanceKey("__scene:6:", "main/clip");
	let rearFails = false;
	const { cache } = exactCache({ rearFails: () => rearFails });
	try {
		const first = await cache.getExactFrameAt({
			mediaId: "asset-1",
			source: SOURCE,
			time: 1,
			instanceKey: capture,
		});
		if (!first) throw new Error("first exact frame missing");
		const firstRear = cache.getDualFrameAtSync({
			mediaId: "asset-1",
			time: 1,
			instanceKey: capture,
		});
		if (!firstRear) throw new Error("first exact rear missing");

		// Same owner, later tick, rear decode unavailable.
		rearFails = true;
		const second = await cache.getExactFrameAt({
			mediaId: "asset-1",
			source: SOURCE,
			time: 2,
			instanceKey: capture,
		});
		if (!second) throw new Error("front must survive a failed rear decode");
		expect(second.timestamp).toBe(2);
		expect(second.pairedRear).toBeUndefined();
		expect(first.pairedRear).toBe(firstRear);
		// Front moved to tick 2; the rear must be absent, not tick 1's pair.
		expect(cache.getCurrentFrame("asset-1", capture)?.timestamp).toBe(2);
		expect(
			cache.getDualFrameAtSync({
				mediaId: "asset-1",
				time: 2,
				instanceKey: capture,
			}),
		).toBeNull();
	} finally {
		restoreCanvas();
	}
});

test("owner release closes the surface's front+rear decoders and awaits them", async () => {
	const restoreCanvas = installThumbnailCanvas();
	const closeGate = Promise.withResolvers<void>();
	const { cache } = exactCache({ closeGate: () => closeGate.promise });
	const owner = "__scene:8:";
	const capture = sourceInstanceKey(owner, "main/clip");
	try {
		await cache.getFrameAt({ mediaId: "asset-1", source: SOURCE, time: 0 });
		const timelineFrame = cache.getCurrentFrame("asset-1");
		if (!timelineFrame) throw new Error("timeline frame missing");
		await cache.getExactFrameAt({
			mediaId: "asset-1",
			source: SOURCE,
			time: 1,
			instanceKey: capture,
		});
		if (
			!cache.getDualFrameAtSync({
				mediaId: "asset-1",
				time: 1,
				instanceKey: capture,
			})
		)
			throw new Error("capture pair missing");

		let released = false;
		const release = cache.releaseSourceOwner(owner).then(() => {
			released = true;
		});
		// The release waits for the native closes instead of firing and forgetting.
		await Promise.resolve();
		expect(released).toBe(false);
		closeGate.resolve();
		await release;
		expect(released).toBe(true);
		// Owned sessions (front and rear) are gone; the timeline session survives.
		expect(cache.getCurrentFrame("asset-1", capture)).toBeNull();
		expect(
			cache.getDualFrameAtSync({
				mediaId: "asset-1",
				time: 1,
				instanceKey: capture,
			}),
		).toBeNull();
		expect(cache.getCurrentFrame("asset-1")).toBe(timelineFrame);

		// The timeline owner can never be released through this seam.
		await cache.releaseSourceOwner("");
		expect(cache.getCurrentFrame("asset-1")).toBe(timelineFrame);
	} finally {
		closeGate.resolve();
		restoreCanvas();
	}
});

test("native decoder FPS counts a completed pair once and ignores cached repeats", async () => {
	const { cache, decodes } = recordingCache({
		...VIDEO_INFO,
		videoTrackCount: 2,
	});
	const tick = spyOn(decodingSampler, "tick").mockImplementation(() => {});
	try {
		await cache.getFrameAt({ mediaId: "fps-clip", source: SOURCE, time: 0 });
		await cache.getFrameAt({ mediaId: "fps-clip", source: SOURCE, time: 0 });
		await cache.getFrameAt({
			mediaId: "fps-clip",
			source: SOURCE,
			time: 1 / 25,
		});
		expect(decodes).toHaveLength(4);
		expect(tick).toHaveBeenCalledTimes(2);
	} finally {
		tick.mockRestore();
		cache.clearAll();
	}
});

test("releaseAll awaits a blocked open, closes its native session and blocks new reads", async () => {
	const calls: string[] = [];
	const openGate = Promise.withResolvers<void>();
	const invoke = mock(
		async (
			_plugin: string,
			command: string,
			payload?: { mediaId: string; timeSecs?: number },
		) => {
			calls.push(command);
			if (command === "media_open") {
				await openGate.promise;
				return VIDEO_INFO;
			}
			if (command === "media_decode_frame")
				return decodedFrame(payload, "video:texture");
			return undefined;
		},
	);
	const cache = new NativeVideoCache(invoke as unknown as typeof invokeNative);

	const read = cache.getFrameAt({
		mediaId: "asset-1",
		source: SOURCE,
		time: 0,
	});
	for (let tick = 0; tick < 10 && !calls.includes("media_open"); tick++)
		await Promise.resolve();
	expect(calls).toContain("media_open");

	let released = false;
	const release = cache.releaseAll({ suspend: true }).then(() => {
		released = true;
	});
	await Promise.resolve();
	// The blocked open still owns a native session, so no close may be issued
	// and the release must not report completion yet.
	expect(calls).not.toContain("media_close");
	expect(released).toBe(false);

	openGate.resolve();
	await release;

	expect(released).toBe(true);
	expect(calls).toContain("media_close");
	// The stale open cannot publish a frame for the session the host closed.
	expect(await read).toBeNull();
	expect(cache.getStats()).toEqual({
		totalSinks: 0,
		activeSinks: 0,
		cachedFrames: 0,
	});

	// New reads stay empty and touch no decoder until the backend reactivates.
	const beforeGatedRead = calls.length;
	expect(
		await cache.getFrameAt({ mediaId: "asset-1", source: SOURCE, time: 0 }),
	).toBeNull();
	expect(calls.length).toBe(beforeGatedRead);

	cache.resumeSessions();
	await cache.getFrameAt({ mediaId: "asset-1", source: SOURCE, time: 0 });
	expect(calls.filter((command) => command === "media_open")).toHaveLength(2);
});

test("releaseAll invalidates an in-flight dual-track decode after seek cancellation", async () => {
	const calls: string[] = [];
	const decodeGate = Promise.withResolvers<void>();
	const invoke = mock(
		async (
			_plugin: string,
			command: string,
			payload?: { mediaId: string; timeSecs?: number },
		) => {
			calls.push(command);
			if (command === "media_open")
				return { ...VIDEO_INFO, videoTrackCount: 2 };
			if (command === "media_decode_frame") {
				await decodeGate.promise;
				return decodedFrame(payload, `video:${payload?.mediaId}:frame`);
			}
			return undefined;
		},
	);
	const cache = new NativeVideoCache(invoke as unknown as typeof invokeNative);

	const read = cache.getFrameAt({
		mediaId: "asset-1",
		source: SOURCE,
		time: 0,
	});
	for (let tick = 0; tick < 10 && !calls.includes("media_decode_frame"); tick++)
		await Promise.resolve();
	expect(
		calls.filter((command) => command === "media_decode_frame"),
	).toHaveLength(2);

	cache.cancelPendingSeeks();
	const release = cache.releaseAll();
	await Promise.resolve();
	expect(calls).not.toContain("media_close");

	decodeGate.resolve();
	await release;
	expect(await read).toBeNull();
	expect(cache.getCurrentFrame("asset-1")).toBeNull();

	const decodeIndex = calls.indexOf("media_decode_frame");
	const closeIndex = calls.indexOf("media_close");
	expect(decodeIndex).toBeGreaterThanOrEqual(0);
	expect(closeIndex).toBeGreaterThan(decodeIndex);
});

test("clearAll stays reusable and does not suspend later opens", async () => {
	const opens: string[] = [];
	const invoke = mock(
		async (
			_plugin: string,
			command: string,
			payload?: { mediaId: string; timeSecs?: number },
		) => {
			if (command === "media_open") {
				opens.push(payload?.mediaId ?? "");
				return VIDEO_INFO;
			}
			if (command === "media_decode_frame")
				return decodedFrame(payload, "video:texture");
			return undefined;
		},
	);
	const cache = new NativeVideoCache(invoke as unknown as typeof invokeNative);

	await cache.getFrameAt({ mediaId: "asset-1", source: SOURCE, time: 0 });
	expect(opens).toHaveLength(1);
	cache.clearAll();
	// No reactivation follows a plain clear: the reusable cache must still be
	// able to open a decoder session (project exit / media clear path).
	const frame = await cache.getFrameAt({
		mediaId: "asset-1",
		source: SOURCE,
		time: 0,
	});
	expect(frame).not.toBeNull();
	expect(opens).toHaveLength(2);
});

test("native frames carry the decoded picture identity, not the request time", async () => {
	const invoke = mock(
		async (_plugin: string, command: string): Promise<unknown> => {
			if (command === "media_open") return VIDEO_INFO;
			if (command === "media_decode_frame") {
				// The decoder answers with the picture it actually resolved to;
				// a capped chase walk can be well behind the requested time.
				return {
					textureId: "video:texture",
					timestampSecs: 0.4,
					sampleIndex: 10,
					durationSecs: 0.08,
				};
			}
			return undefined;
		},
	);
	const cache = new NativeVideoCache(invoke as unknown as typeof invokeNative);
	try {
		const frame = await cache.getFrameAt({
			mediaId: "asset-1",
			source: SOURCE,
			time: 1,
		});
		if (frame?.kind !== "native-texture")
			throw new Error("native frame missing");
		expect(frame.textureId).toBe("video:texture");
		expect(frame.timestamp).toBeCloseTo(0.4, 6);
		expect(frame.sampleIndex).toBe(10);
	} finally {
		cache.clearAll();
	}
});
