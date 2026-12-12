import { describe, expect, test } from "bun:test";
import type { TScene, RetimeConfig } from "@/lib/timeline/types";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import { getSourceTimeAtClipTime } from "@/lib/retime";
import {
	mt,
	sceneWithTracks,
	videoElement as validVideo,
	audioElement,
	audioTrack,
} from "@/test-utils/factories";
import {
	collectUsedRanges,
	mapTime,
	mergeRanges,
	remapSceneForPackedRanges,
	type SourceRange,
} from "@/lib/templates/pack-ranges";

const S = TICKS_PER_SECOND;
function videoElement(
	overrides: Partial<{
		id: string;
		mediaId: string;
		startTime: number;
		duration: number;
		trimStart: number;
		trimEnd: number;
		retime: RetimeConfig;
	}> = {},
) {
	return {
		id: overrides.id ?? "el-1",
		type: "video",
		name: "clip",
		mediaId: overrides.mediaId ?? "m-1",
		startTime: overrides.startTime ?? 0,
		duration: overrides.duration ?? 10 * S,
		trimStart: overrides.trimStart ?? 0,
		trimEnd: overrides.trimEnd ?? 0,
		retime: overrides.retime,
		params: {},
	};
}

function sceneWith(elements: unknown[]): TScene {
	return {
		id: "scene-1",
		name: "Scene",
		tracks: {
			main: { id: "t-main", elements },
			overlay: [],
			audio: [],
		},
	} as unknown as TScene;
}

describe("mergeRanges", () => {
	test("sorts and merges overlapping ranges", () => {
		const merged = mergeRanges([
			{ start: 20 * S, end: 30 * S },
			{ start: 0, end: 10 * S },
			{ start: 5 * S, end: 8 * S },
		]);
		expect(merged).toEqual([
			{ start: 0, end: 10 * S },
			{ start: 20 * S, end: 30 * S },
		]);
	});

	test("merges ranges separated by less than the gap", () => {
		const merged = mergeRanges(
			[
				{ start: 0, end: 10 * S },
				{ start: 10 * S + 500, end: 12 * S },
			],
			S,
		);
		expect(merged).toEqual([{ start: 0, end: 12 * S }]);
	});

	test("keeps ranges separated by more than the gap disjoint", () => {
		const merged = mergeRanges(
			[
				{ start: 0, end: 10 * S },
				{ start: 12 * S, end: 20 * S },
			],
			S,
		);
		expect(merged).toHaveLength(2);
	});

	test("empty input yields empty output", () => {
		expect(mergeRanges([])).toEqual([]);
	});
});

describe("collectUsedRanges", () => {
	test("unions split clips sharing one mediaId", () => {
		// 8 GB source split: first 30 s used as [10s..25s] and [40s..55s].
		const scene = sceneWith([
			videoElement({ id: "a", trimStart: 10 * S, duration: 15 * S }),
			videoElement({
				id: "b",
				startTime: 15 * S,
				trimStart: 40 * S,
				duration: 15 * S,
			}),
		]);
		const ranges = collectUsedRanges(scene);
		expect(ranges.get("m-1")).toEqual([
			{ start: 10 * S, end: 25 * S },
			{ start: 40 * S, end: 55 * S },
		]);
	});

	test("zero-duration elements contribute nothing", () => {
		const scene = sceneWith([videoElement({ duration: 0 })]);
		expect(collectUsedRanges(scene).size).toBe(0);
	});
});
test("uses retime-aware source span for constant speed", () => {
	const scene = sceneWith([
		videoElement({
			trimStart: 10 * S,
			duration: 10 * S,
			retime: { rate: 2 },
		}),
	]);
	expect(collectUsedRanges(scene).get("m-1")).toEqual([
		{ start: 10 * S, end: 30 * S },
	]);
});

describe("mapTime", () => {
	const ranges: SourceRange[] = [
		{ start: 10 * S, end: 20 * S },
		{ start: 40 * S, end: 50 * S },
	];

	test("maps inside-range times linearly", () => {
		expect(mapTime(10 * S, ranges)).toBe(0);
		expect(mapTime(15 * S, ranges)).toBe(5 * S);
		expect(mapTime(20 * S, ranges)).toBe(10 * S);
	});

	test("skips gap time and continues in the second range", () => {
		expect(mapTime(45 * S, ranges)).toBe(15 * S);
	});

	test("clamps times outside all ranges", () => {
		expect(mapTime(0, ranges)).toBe(0);
		expect(mapTime(99 * S, ranges)).toBe(20 * S);
	});
});

describe("remapSceneForPackedRanges", () => {
	test("remaps split clips onto the packed timeline", () => {
		const scene = sceneWith([
			videoElement({
				id: "a",
				startTime: 0,
				trimStart: 10 * S,
				duration: 15 * S,
			}),
			videoElement({
				id: "b",
				startTime: 15 * S,
				trimStart: 40 * S,
				duration: 15 * S,
			}),
		]);
		const packMap = collectUsedRanges(scene);
		const remapped = remapSceneForPackedRanges({ scene, packMap });

		const [a, b] = remapped.tracks.main.elements as Array<{
			startTime: number;
			trimStart: number;
			duration: number;
		}>;
		// First clip: [10s..25s] -> packed [0..15s]
		expect(a.trimStart).toBe(0);
		expect(a.duration).toBe(15 * S);
		expect(a.startTime).toBe(0); // timeline placement unchanged
		// Second clip: [40s..55s] -> packed [15s..30s]
		expect(b.trimStart).toBe(15 * S);
		expect(b.duration).toBe(15 * S);
		expect(b.startTime).toBe(15 * S);
	});

	test("leaves scenes without packed media untouched", () => {
		const scene = sceneWith([videoElement()]);
		const remapped = remapSceneForPackedRanges({
			scene,
			packMap: new Map(),
		});
		expect(remapped).toEqual(scene);
	});

	test("does not mutate the input scene", () => {
		const scene = sceneWith([
			videoElement({ trimStart: 10 * S, duration: 15 * S }),
		]);
		const packMap = collectUsedRanges(scene);
		remapSceneForPackedRanges({ scene, packMap });
		const element = scene.tracks.main.elements[0] as {
			trimStart: number;
		};
		expect(element.trimStart).toBe(10 * S);
	});
	test("preserves visible curve mapping and hidden handles across packed source gaps", () => {
		const original = validVideo({
			mediaId: "m-1",
			trimStart: mt(40),
			duration: mt(4),
			retime: {
				mode: "curve",
				points: [
					{
						id: "hidden",
						sourceTime: mt(38),
						rate: 1,
						segmentToNext: "bezier",
						tangentMode: "broken",
						rightHandle: { dt: mt(1), dv: 0.4 },
					},
					{
						id: "visible",
						sourceTime: mt(42),
						rate: 2,
						segmentToNext: "linear",
						tangentMode: "auto",
					},
				],
			},
		});
		const input = sceneWithTracks({
			mainElements: [
				validVideo({ mediaId: "m-1", trimStart: mt(5), duration: mt(1) }),
				original,
			],
		});
		const packMap = collectUsedRanges(input);
		const remapped = remapSceneForPackedRanges({ scene: input, packMap });
		const element = remapped.tracks.main.elements[1];
		if (element.type !== "video" || element.retime?.mode !== "curve")
			throw new Error("fixture");
		expect(element.duration).toBe(original.duration);
		expect(element.startTime).toBe(original.startTime);
		expect(element.trimStart).toBe(mt(1));
		expect(element.trimEnd).toBe(mt(0));
		expect(
			element.retime.points.map((point) => Number(point.sourceTime)),
		).toEqual([-S, 3 * S]);
		expect(element.retime.points[0].rightHandle).toEqual({
			dt: mt(1),
			dv: 0.4,
		});
		for (const seconds of [0, 0.5, 1, 2, 4]) {
			const before = getSourceTimeAtClipTime({
				clipTime: mt(seconds),
				retime: original.retime,
				sourceStart: original.trimStart,
			});
			const after = getSourceTimeAtClipTime({
				clipTime: mt(seconds),
				retime: element.retime,
				sourceStart: element.trimStart,
			});
			expect(after).toBeCloseTo(before, 5);
		}
		const first = remapped.tracks.main.elements[0];
		if (first.type !== "video") throw new Error("fixture");
		expect(Number(first.sourceDuration)).toBeCloseTo(
			Number(element.sourceDuration),
			5,
		);
		expect(Number(first.trimEnd)).toBeCloseTo(
			Number(first.sourceDuration) - S,
			5,
		);
		expect(
			original.retime?.mode === "curve" && original.retime.points[0].sourceTime,
		).toBe(mt(38));
	});

	test("packs uploaded audio using source speed while retaining timeline duration", () => {
		const audio = audioElement({
			mediaId: "audio",
			trimStart: mt(10),
			duration: mt(5),
			retime: { rate: 2 },
		});
		const input = sceneWithTracks({
			audioTracks: [audioTrack({ elements: [audio] })],
		});
		const packMap = collectUsedRanges(input);
		expect(packMap.get("audio")).toEqual([{ start: 10 * S, end: 20 * S }]);
		const result = remapSceneForPackedRanges({ scene: input, packMap }).tracks
			.audio[0].elements[0];
		expect(result.duration).toBe(mt(5));
		expect(result.trimStart).toBe(mt(0));
		expect(result.trimEnd).toBe(mt(0));
		expect(result.sourceDuration).toBe(mt(10));
	});
});
