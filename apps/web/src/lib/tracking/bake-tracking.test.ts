import { describe, expect, it, mock } from "bun:test";
import type { ScalarChannel } from "@/lib/animation/types";
import { mediaTime } from "@/lib/wasm";
import type { DirectTrackingPose } from "@rimecut/provider-panorama-direct";
import { trackingPointToDisplayPoint } from "./panorama-tracking-projection";

let poseTransform = (point: { x: number; y: number }) => point;

mock.module("@rimecut/provider-panorama-direct", () => ({
	trackingUvToRawUv: (point: { x: number; y: number }) => poseTransform(point),
}));

// Bun must register this workspace-provider mock before evaluating the module
// under test, so a static import cannot preserve the required load order.
const { bakeTrackingToKeyframes, clearTrackingFromHostContext } = await import(
	"./bake-tracking"
);

const tracked = (frame: number, time: number, x: number, y: number) => ({
	result: {
		frame,
		time,
		points: [{ x, y, status: 0, error: 0 }],
	},
	pose: null,
});
const scalarChannel = (id: string, value: number): ScalarChannel => ({
	keys: [
		{
			id,
			time: mediaTime({ ticks: 0 }),
			value,
			segmentToNext: "linear",
			tangentMode: "auto",
		},
	],
});

describe("tracking bake channels", () => {
	it("centers a tracked ground point when AVM follow distance is animated", () => {
		let written: Array<{ propertyPath: string; time: number; value: number }> =
			[];
		const point = { x: 0.5, y: 0.75 };
		bakeTrackingToKeyframes({
			editor: {
				timeline: {
					upsertKeyframes: ({ keyframes }) => {
						written = keyframes;
					},
				},
			},
			trackId: "main",
			elementId: "avm",
			applyMode: "position",
			ticksPerSecond: 120_000,
			resultsByMarker: {
				marker: [
					tracked(0, 0, point.x, point.y),
					tracked(30, 1, point.x, point.y),
				],
			},
			markerIds: ["marker"],
			panoramaSourceModel: "equirectangular",
			panoramaElement: {
				params: { "panorama.mode": "avm", "panorama.avmDistance": 4 },
				animations: {
					"panorama.avmDistance": {
						keys: [
							{
								...scalarChannel("start", 2).keys[0],
								value: 2,
								time: mediaTime({ ticks: 0 }),
							},
							{
								...scalarChannel("end", 4).keys[0],
								value: 4,
								time: mediaTime({ ticks: 120_000 }),
							},
						],
					},
				},
			},
		});
		for (const [time, distance] of [
			[0, 2],
			[120_000, 4],
		]) {
			const pan = written.find(
				(k) => k.time === time && k.propertyPath === "panorama.pan",
			)?.value;
			const tilt = written.find(
				(k) => k.time === time && k.propertyPath === "panorama.tilt",
			)?.value;
			expect(pan).toBeDefined();
			expect(tilt).toBeDefined();
			const display = trackingPointToDisplayPoint(point, {
				mode: "avm",
				avmDistance: distance,
				fov: 100,
				distortion: 0,
				aspect: 16 / 9,
				pan,
				tilt,
				roll: 0,
				sourceModel: "equirectangular",
			});
			expect(display?.x).toBeCloseTo(0.5, 6);
			expect(display?.y).toBeCloseTo(0.5, 6);
		}
	});
	it("bakes panorama position to seam-continuous pan and tilt keyframes", () => {
		let written: Array<{ propertyPath: string; time: number; value: number }> =
			[];
		const result = bakeTrackingToKeyframes({
			editor: {
				timeline: {
					upsertKeyframes: ({ keyframes }) => {
						written = keyframes;
					},
				},
			},
			trackId: "main",
			elementId: "clip",
			applyMode: "position",
			ticksPerSecond: 120_000,
			resultsByMarker: {
				marker: [tracked(1, 1, 0.99, 0.5), tracked(2, 2, 0.01, 0.25)],
			},
			markerIds: ["marker"],
			panoramaSourceModel: "equirectangular",
		});

		expect(result.keyframesWritten).toBe(4);
		expect(written.map(({ propertyPath }) => propertyPath)).toEqual([
			"panorama.pan",
			"panorama.tilt",
			"panorama.pan",
			"panorama.tilt",
		]);
		expect(written[0]?.value).toBeCloseTo(-176.4, 10);
		expect(written[1]?.value).toBeCloseTo(0, 10);
		expect(written[2]?.value).toBeCloseTo(-183.6, 10);
		expect(written[3]?.value).toBeCloseTo(-45, 10);
	});

	it("re-indexes panorama bbox corners before deriving scale", () => {
		let written: Array<{ propertyPath: string; time: number; value: number }> =
			[];
		const pose: DirectTrackingPose = {
			packedCalibration: [],
			stabilizationQuaternion: [1, 0, 0, 0],
		};
		poseTransform = ({ x, y }) => ({ x: x + y * y, y });
		try {
			const first = tracked(1, 1, 0.2, 0.2);
			const second = tracked(2, 2, 0.2, 0.6);
			const result = bakeTrackingToKeyframes({
				editor: {
					timeline: {
						upsertKeyframes: ({ keyframes }) => {
							written = keyframes;
						},
					},
				},
				trackId: "main",
				elementId: "clip",
				applyMode: "scale",
				ticksPerSecond: 120_000,
				resultsByMarker: {
					marker: [
						{
							result: { ...first.result, bbox: [0.1, 0.1, 0.2, 0.2] },
							pose,
						},
						{
							result: { ...second.result, bbox: [0.1, 0.5, 0.2, 0.8] },
							pose,
						},
					],
				},
				markerIds: ["marker"],
				panoramaSourceModel: "equirectangular",
			});

			expect(result.keyframesWritten).toBe(2);
			expect(written[0]?.value).toBeCloseTo(1, 10);
			expect(written[1]?.value).toBeCloseTo(Math.sqrt(0.147 / 0.013), 10);
		} finally {
			poseTransform = (point) => point;
		}
	});
	it("keeps normal-video position on the existing tracking result channels", () => {
		let paths: string[] = [];
		bakeTrackingToKeyframes({
			editor: {
				timeline: {
					upsertKeyframes: ({ keyframes }) => {
						paths = keyframes.map(({ propertyPath }) => propertyPath);
					},
				},
			},
			trackId: "main",
			elementId: "clip",
			applyMode: "position",
			ticksPerSecond: 120_000,
			resultsByMarker: { marker: [tracked(1, 1, 0.25, 0.75)] },
			markerIds: ["marker"],
		});

		expect(paths).toEqual(["tracking.result.x", "tracking.result.y"]);
	});

	it("clears panorama and legacy tracking result keyframes", () => {
		let removed: string[] = [];
		const result = clearTrackingFromHostContext({
			editor: {
				timeline: {
					removeKeyframes: ({ keyframes }) => {
						removed = keyframes.map(({ propertyPath }) => propertyPath);
					},
				},
			},
			trackId: "main",
			elementId: "clip",
			animations: {
				"panorama.pan": scalarChannel("pan", 0),
				"tracking.result.x": scalarChannel("x", 0.5),
			},
			markerIds: [],
		});

		expect(result.keyframesRemoved).toBe(2);
		expect(removed).toEqual(["panorama.pan", "tracking.result.x"]);
	});
});
