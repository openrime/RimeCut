import { describe, expect, test } from "bun:test";
import {
	comparePanoramaBaseOutputs,
	compareTrackingProviderOutputs,
	normalizeTrackingMethodResult,
	type PanoramaProviderOutput,
	type TrackingProviderOutput,
} from "../provider-parity";

const trackingReference: readonly TrackingProviderOutput[] = [
	{
		targetId: "marker-1",
		frame: 12,
		time: 0.4,
		bbox: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
		points: [{ x: 0.25, y: 0.4, status: 0, error: 0.02 }],
		confidence: 0.91,
		lost: false,
		classLabel: "person",
		trackId: 7,
	},
];

const panoramaReference: PanoramaProviderOutput = {
	passes: [
		{
			shader: "panorama-direct",
			packedParams: [1, 2, 3],
			packedCalibration: [4, 5, 6],
			auxTextureId: "rear",
			auxTextureWidth: 2880,
			auxTextureHeight: 2880,
		},
	],
};

describe("tracking provider parity", () => {
	test("accepts equivalent outputs within numeric tolerance", () => {
		const point = trackingReference[0].points?.[0];
		if (!point) throw new Error("tracking fixture point missing");
		const candidate: readonly TrackingProviderOutput[] = [
			{
				...trackingReference[0],
				time: trackingReference[0].time + 1e-7,
				points: [{ ...point, x: point.x + 1e-7 }],
			},
		];

		expect(
			compareTrackingProviderOutputs(trackingReference, candidate, {
				absoluteTolerance: 1e-6,
			}),
		).toEqual({ equal: true, diffs: [] });
	});
	test("reports identity, label, bbox, and lost-state drift", () => {
		const bbox = trackingReference[0].bbox;
		if (!bbox) throw new Error("tracking fixture bbox missing");
		const candidate: readonly TrackingProviderOutput[] = [
			{
				...trackingReference[0],
				trackId: 9,
				classLabel: "car",
				lost: true,
				bbox: { ...bbox, x: 0.25 },
			},
		];

		const report = compareTrackingProviderOutputs(trackingReference, candidate);
		expect(report.equal).toBe(false);
		expect(report.diffs.map((diff) => diff.path)).toEqual([
			"[0].bbox.x",
			"[0].classLabel",
			"[0].lost",
			"[0].trackId",
		]);
	});

	test("rejects frame sequence length drift", () => {
		const report = compareTrackingProviderOutputs(trackingReference, []);
		expect(report.equal).toBe(false);
		expect(report.diffs[0]?.path).toBe("[0]");
	});

	test("normalizes legacy method output into the provider snapshot shape", () => {
		const normalized = normalizeTrackingMethodResult("marker-1", {
			frame: 12,
			time: 0.4,
			points: [{ x: 0.25, y: 0.4, status: 0, error: 0.02 }],
			bbox: [0.1, 0.2, 0.4, 0.6],
			classLabel: "person",
			trackId: 7,
		});
		const expected: TrackingProviderOutput = {
			...trackingReference[0],
			confidence: 1,
		};
		expect(
			compareTrackingProviderOutputs([expected], [normalized], {
				absoluteTolerance: 1e-12,
			}),
		).toEqual({ equal: true, diffs: [] });
	});

	test("normalizes an empty legacy point set with current adapter lost semantics", () => {
		expect(
			normalizeTrackingMethodResult("marker-1", {
				frame: 13,
				time: 0.433,
				points: [],
			}),
		).toMatchObject({ confidence: 0, lost: true, points: [] });
	});

	test("treats NaN as equal only to NaN", () => {
		const point = trackingReference[0].points?.[0];
		if (!point) throw new Error("tracking fixture point missing");
		const withError = (error: number): readonly TrackingProviderOutput[] => [
			{
				...trackingReference[0],
				points: [{ ...point, error }],
			},
		];

		expect(
			compareTrackingProviderOutputs(withError(Number.NaN), withError(0)).equal,
		).toBe(false);
		expect(
			compareTrackingProviderOutputs(
				withError(Number.NaN),
				withError(Number.NaN),
			).equal,
		).toBe(true);
	});

	test("treats omitted optional fields as equivalent to undefined", () => {
		const reference: readonly TrackingProviderOutput[] = [
			{
				...trackingReference[0],
				classLabel: undefined,
				trackId: undefined,
			},
		];
		const candidate: readonly TrackingProviderOutput[] = [
			{ ...trackingReference[0] },
		];
		delete (candidate[0] as { classLabel?: string }).classLabel;
		delete (candidate[0] as { trackId?: number }).trackId;

		expect(compareTrackingProviderOutputs(reference, candidate).equal).toBe(
			true,
		);
	});

	test("rejects non-finite tolerance and non-integer diff limits", () => {
		expect(() =>
			compareTrackingProviderOutputs(trackingReference, trackingReference, {
				absoluteTolerance: Number.NaN,
			}),
		).toThrow("absoluteTolerance");
		expect(() =>
			compareTrackingProviderOutputs(trackingReference, trackingReference, {
				maxDiffs: 1.5,
			}),
		).toThrow("maxDiffs");
	});
});

describe("panorama provider base-output parity", () => {
	test("ignores provider metadata while comparing the shared Direct pass", () => {
		const candidate: PanoramaProviderOutput = {
			passes: [
				{
					...panoramaReference.passes[0],
					backendDescriptor: {
						backendId: "controlpts",
						payload: { requestId: 42 },
					},
				},
			],
		};

		expect(comparePanoramaBaseOutputs(panoramaReference, candidate)).toEqual({
			equal: true,
			diffs: [],
		});
	});

	test("reports packed parameter and calibration drift", () => {
		const pass = panoramaReference.passes[0];
		if (!pass) throw new Error("panorama fixture pass missing");
		const candidate: PanoramaProviderOutput = {
			passes: [
				{
					...pass,
					packedParams: [pass.packedParams[0], 9, pass.packedParams[2]],
					packedCalibration: [
						pass.packedCalibration[0],
						pass.packedCalibration[1],
						8,
					],
				},
			],
		};

		const report = comparePanoramaBaseOutputs(panoramaReference, candidate);
		expect(report.equal).toBe(false);
		expect(report.diffs.map((diff) => diff.path)).toEqual([
			"passes[0].packedCalibration[2]",
			"passes[0].packedParams[1]",
		]);
	});
});
