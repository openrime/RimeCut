import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { AssetThumbnailPlanContext } from "@rimecut/api";
import * as platform from "@/lib/plugins/platform";

afterEach(() => mock.restore());

import { buildDefaultVideoSampler } from "../default-video-sampler";

test.each([
	{
		panoramic: undefined,
		count: 2,
		tracks: 1,
		expected: [
			[0, 0.25],
			[0, 0.75],
		],
	},
	{ panoramic: undefined, count: 1, tracks: 1, expected: [[0, 0]] },
	{
		panoramic: { projection: "equirectangular" },
		count: 2,
		tracks: 1,
		expected: [
			[0, 0.25],
			[0, 0.75],
		],
	},
	{
		panoramic: undefined,
		count: 2,
		tracks: 2,
		expected: [
			[0, 0.25],
			[0, 0.75],
		],
	},
])("samples all filmstrip sources through the keyframe-only source contract", async ({
	panoramic,
	count,
	tracks,
	expected,
}) => {
	const calls: (readonly (number | undefined)[])[] = [];
	const getSample = async (...request: [number, number]) => {
		calls.push(request);
		return null;
	};
	const sampler = buildDefaultVideoSampler();
	const ctx: AssetThumbnailPlanContext = {
		asset: { width: 128, height: 72, duration: 1, panoramic },
		source: { kind: "native-path", path: "clip.mp4" },
		frameHeight: 96,
		targetFrameCount: count,
		signal: new AbortController().signal,
		context: {
			openVideoSource: async () => ({
				durationSec: 1,
				trackCount: tracks,
				getSample,
				close() {},
			}),
		},
	};
	const plan = await sampler.plan(ctx);
	await sampler
		.sample({ ...ctx, plan })
		[Symbol.asyncIterator]()
		.next();
	expect(calls).toEqual([...expected]);
});

test.each([
	90, 180, 270,
])("native ordinary thumbnails rotate %i clockwise once", async (rotation) => {
	spyOn(platform, "getCurrentPlatform").mockReturnValue("windows");
	const draw = mock(() => {});
	const close = mock(() => {});
	const ctx: AssetThumbnailPlanContext = {
		asset: {
			width: 128,
			height: 72,
			duration: 1,
			rotation,
			dimensionSpace: "coded",
		},
		source: { kind: "native-path", path: "clip.mp4" },
		frameHeight: 96,
		targetFrameCount: 1,
		signal: new AbortController().signal,
		context: {
			openVideoSource: async () => ({
				durationSec: 1,
				trackCount: 1,
				getSample: async () => ({ timestamp: 0, draw, close }),
				close() {},
			}),
		},
	};
	const sampler = buildDefaultVideoSampler();
	const plan = await sampler.plan(ctx);
	expect(plan.frameAspectRatio).toBe(rotation === 180 ? 128 / 72 : 72 / 128);
	const calls: unknown[][] = [];
	const canvas = {
		save: () => {
			calls.push(["save"]);
		},
		restore: () => {
			calls.push(["restore"]);
		},
		translate: (x: number, y: number) => {
			calls.push(["translate", x, y]);
		},
		rotate: (r: number) => {
			calls.push(["rotate", r]);
		},
	} as OffscreenCanvasRenderingContext2D;
	const frames = sampler.sample({ ...ctx, plan })[Symbol.asyncIterator]();
	const frame = await frames.next();
	if (frame.done) throw new Error("Missing thumbnail");
	frame.value.paint(canvas, 10, 20, 54, 96);
	expect(calls).toEqual([
		["save"],
		["translate", 37, 68],
		["rotate", (rotation * Math.PI) / 180],
		["restore"],
	]);
	expect(draw).toHaveBeenCalledWith(
		canvas,
		rotation === 180 ? -27 : -48,
		rotation === 180 ? -48 : -27,
		rotation === 180 ? 54 : 96,
		rotation === 180 ? 96 : 54,
	);
	await frames.next();
	expect(close).toHaveBeenCalledTimes(1);
});

test("Web and equirectangular plans retain their existing geometry", async () => {
	const sampler = buildDefaultVideoSampler();
	const base: AssetThumbnailPlanContext = {
		asset: { width: 128, height: 72, duration: 1, rotation: 90 },
		source: { kind: "file", file: new File([], "clip.mp4") },
		frameHeight: 96,
		targetFrameCount: 1,
		signal: new AbortController().signal,
		context: {},
	};
	expect((await sampler.plan(base)).frameAspectRatio).toBe(128 / 72);
	expect(
		(
			await sampler.plan({
				...base,
				asset: { ...base.asset, panoramic: { projection: "equirectangular" } },
			})
		).frameAspectRatio,
	).toBe(2);
});

test("native panorama samples bypass ordinary rotation during paint", async () => {
	spyOn(platform, "getCurrentPlatform").mockReturnValue("windows");
	const draw = mock(() => {});
	const sampler = buildDefaultVideoSampler();
	const ctx: AssetThumbnailPlanContext = {
		asset: {
			width: 128,
			height: 72,
			duration: 1,
			rotation: 90,
			panoramic: { projection: "equirectangular" },
		},
		source: { kind: "native-path", path: "panorama.mp4" },
		frameHeight: 96,
		targetFrameCount: 1,
		signal: new AbortController().signal,
		context: {
			openVideoSource: async () => ({
				durationSec: 1,
				trackCount: 1,
				getSample: async () => ({ timestamp: 0, draw, close() {} }),
				close() {},
			}),
		},
	};
	const plan = await sampler.plan(ctx);
	expect(plan.frameAspectRatio).toBe(2);
	const frames = sampler.sample({ ...ctx, plan })[Symbol.asyncIterator]();
	const frame = await frames.next();
	if (frame.done) throw new Error("Missing thumbnail");
	const canvas = {} as OffscreenCanvasRenderingContext2D;
	frame.value.paint(canvas, 10, 20, 192, 96);
	expect(draw).toHaveBeenCalledWith(canvas, 10, 20, 192, 96);
	await frames.next();
});

test.each([
	"macos",
	"android",
	"ios",
	"linux",
	"web",
] as const)("%s native source retains existing geometry and paint", async (name) => {
	spyOn(platform, "getCurrentPlatform").mockReturnValue(name);
	const draw = mock(() => {});
	const sampler = buildDefaultVideoSampler();
	const ctx: AssetThumbnailPlanContext = {
		asset: { width: 128, height: 72, duration: 1, rotation: 90 },
		source: { kind: "native-path", path: "clip.mp4" },
		frameHeight: 96,
		targetFrameCount: 1,
		signal: new AbortController().signal,
		context: {
			openVideoSource: async () => ({
				durationSec: 1,
				trackCount: 1,
				getSample: async () => ({ timestamp: 0, draw, close() {} }),
				close() {},
			}),
		},
	};
	const plan = await sampler.plan(ctx);
	expect(plan.frameAspectRatio).toBe(128 / 72);
	const frames = sampler.sample({ ...ctx, plan })[Symbol.asyncIterator]();
	const frame = await frames.next();
	if (frame.done) throw new Error("Missing thumbnail");
	const canvas = {} as OffscreenCanvasRenderingContext2D;
	frame.value.paint(canvas, 10, 20, 128, 72);
	expect(draw).toHaveBeenCalledWith(canvas, 10, 20, 128, 72);
	await frames.next();
});

test("cell aspect follows persisted dimension space across backend switches", async () => {
	const sampler = buildDefaultVideoSampler();
	const base: AssetThumbnailPlanContext = {
		asset: { width: 72, height: 128, duration: 1, rotation: 90 },
		source: { kind: "native-path", path: "clip.mp4" },
		frameHeight: 96,
		targetFrameCount: 1,
		signal: new AbortController().signal,
		context: {
			openVideoSource: async () => ({
				durationSec: 1,
				trackCount: 1,
				getSample: async () => null,
				close() {},
			}),
		},
	};
	expect((await sampler.plan(base)).frameAspectRatio).toBe(72 / 128);
	expect(
		(
			await sampler.plan({
				...base,
				asset: { ...base.asset, dimensionSpace: "display" },
			})
		).frameAspectRatio,
	).toBe(72 / 128);
	expect(
		(
			await sampler.plan({
				...base,
				context: {},
				asset: {
					...base.asset,
					width: 128,
					height: 72,
					dimensionSpace: "coded",
				},
			})
		).frameAspectRatio,
	).toBe(72 / 128);
});
