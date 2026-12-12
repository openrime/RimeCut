import { beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { initSync, StabilizerEngine } from "../../wasm/pkg/gyro_stabilizer.js";
import {
	sessionGetCorrection,
	sessionGetFrameTransform,
	sessionGetRollingShutterCorrections,
	sessionGetSourceOrientation,
	type StabilizerSessionPayload,
} from "./stabilizer-session";

beforeAll(() => {
	initSync({
		module: readFileSync(
			new URL("../../wasm/pkg/gyro_stabilizer_bg.wasm", import.meta.url),
		),
	});
});

const readoutTimeMs = 20;
const timestampUs = 700_000;

test("a later IMU span cannot change the earlier frame or rolling shutter samples", () => {
	const times = [0, 10_000, 20_000, 30_000, 1_040_000, 1_050_000, 1_080_000];
	const render = (laterYaw: number, pano: number, recorded: boolean) => {
		const data = times.flatMap((t) => {
			const a = t >= 1_040_000 ? laterYaw / 2 : 0;
			return [t, Math.cos(a), 0, Math.sin(a), 0];
		});
		const engine = StabilizerEngine.fromQuaternions(
			Float64Array.from(data),
			times.length,
		);
		try {
			if (recorded)
				engine.setVideoFrameTimes(Float64Array.of(0, 1_050_000, 1_080_000));
			engine.smooth(10, Float64Array.of(1, 30, pano, 0));
			engine.set_lens(80, 80, 32, 24, 0, 0, 0, 0, 64, 48);
			engine.compute_transforms(30, 1080, 64, 48, 64, 48, 1, 10, 1);
			const outputs = [
				engine.get_frame_transform(30_000, 0),
				...[0, 1, 2, 3].map((dir) =>
					engine.get_rolling_shutter_corrections(30_000, 10, dir, 8, 0),
				),
			];
			expect(outputs.every((values) => values.length > 0)).toBe(true);
			return outputs.map((values) => Array.from(values));
		} finally {
			engine.free();
		}
	};
	for (const pano of [0, 1]) {
		for (const recorded of [false, true]) {
			expect(render(Math.PI / 2, pano, recorded)).toEqual(
				render(0, pano, recorded),
			);
		}
	}
});

test("INSV frame-center rows use recorded capture time minus half exposure", () => {
	// Accelerating rotation exposes a shifted window; constant angular speed
	// would produce identical relative row rotations at every frame time.
	const data = new Float64Array(1001 * 5);
	for (let i = 0; i <= 1000; i++) {
		const angle = (i / 1000) ** 2;
		data.set([i * 1000, Math.cos(angle / 2), 0, Math.sin(angle / 2), 0], i * 5);
	}
	const value = StabilizerEngine.fromQuaternions(data, 1001);
	value.smooth(10, new Float64Array([0.5, 30, 0, 0]));
	const payload: StabilizerSessionPayload = {
		engine: value,
		frameCenterUsesExposure: true,
		exposureTrack: [
			{ timestamp_us: 666_667, shutterSpeed: 0.008 },
			{ timestamp_us: 700_000, shutterSpeed: 0.004 },
			{ timestamp_us: 733_333, shutterSpeed: 0.002 },
		],
	};
	try {
		for (const pts of [699_999, 700_031]) {
			const rows = sessionGetRollingShutterCorrections(payload, pts, {
				readoutTimeMs: 20,
				direction: 0,
				sampleCount: 3,
				target: "frame-center",
			});
			const expected = [0.688, 0.698, 0.708].flatMap((t) => {
				const angle = t * t - 0.698 ** 2;
				return [Math.cos(angle / 2), 0, Math.sin(angle / 2), 0];
			});
			near(rows, expected);
		}
	} finally {
		value.free();
	}
});

test("verified INSV exposure timing drives center, rows and flat transforms", () => {
	const value = engine();
	const center = 675_000;
	const payload: StabilizerSessionPayload = {
		engine: value,
		frameCenterUsesExposure: true,
		exposureTrack: [{ timestamp_us: 703_000, shutterSpeed: 0.001 }],
		frameExposureTiming: {
			pts: Float64Array.of(666_667, timestampUs, 733_333),
			centers: Float64Array.of(641_667, center, 708_333),
		},
	};
	try {
		value.set_sync_offset(3);
		for (const readout of [0, readoutTimeMs]) {
			const end = center + readout * 500;
			const options = { readoutTimeMs: readout };
			near(
				sessionGetSourceOrientation(payload, timestampUs, options),
				value.getSourceOrientation(center, 0),
			);
			near(
				sessionGetCorrection(payload, timestampUs, options),
				value.get_correction_quaternion(end, readout, 0),
			);
		}
		const end = center + readoutTimeMs * 500;
		near(
			sessionGetRollingShutterCorrections(payload, timestampUs, {
				readoutTimeMs,
				direction: 1,
				sampleCount: 7,
				target: "frame-center",
			}),
			value.get_rolling_shutter_corrections_to_frame_center(
				end,
				readoutTimeMs,
				1,
				7,
				0,
			),
		);
		// The flat query with no configured row interval uses the mapped center.
		value.compute_transforms(30, 2000, 64, 48, 64, 48, 1, 0, 1);
		near(
			sessionGetFrameTransform(payload, timestampUs),
			value.get_frame_transform(center, 0),
		);
	} finally {
		value.free();
	}
});

function engine() {
	const data = new Float64Array(2001 * 5);
	for (let i = 0; i <= 2000; i++) {
		const angle = 0.4 * Math.sin(i / 91) + (i * i) / 3_000_000;
		data.set([i * 1000, Math.cos(angle / 2), 0, Math.sin(angle / 2), 0], i * 5);
	}
	const value = StabilizerEngine.fromQuaternions(data, 2001);
	value.smooth(10, new Float64Array([0.5, 30, 0, 0]));
	value.set_lens(100, 100, 32, 24, 0, 0, 0, 0, 64, 48);
	value.compute_transforms(30, 2000, 64, 48, 64, 48, 1, readoutTimeMs, 1);
	return value;
}

function near(
	actual: readonly number[] | undefined,
	expected: ArrayLike<number>,
) {
	expect(actual).toBeDefined();
	expect(actual?.length).toBe(expected.length);
	for (let i = 0; i < expected.length; i++)
		expect(actual?.[i]).toBeCloseTo(expected[i], 6);
}

test("source orientation uses the same exposure centre as correction queries", () => {
	const data = new Float64Array([
		0,
		1,
		0,
		0,
		0,
		1_000_000,
		Math.cos(0.5),
		0,
		0,
		Math.sin(0.5),
	]);
	const value = StabilizerEngine.fromQuaternions(data, 2);
	try {
		value.set_sync_offset(3);
		const q = value.getSourceOrientation(513_000, 20);
		expect(q.length).toBe(4);
		// EOF 513ms - sync 3ms - half readout 10ms = 500ms.
		expect(q[0]).toBeCloseTo(Math.cos(0.25), 8);
		expect(q[3]).toBeCloseTo(Math.sin(0.25), 8);

		value.set_sync_drift_ppm(10_000);
		const drifted = value.getSourceOrientation(513_000, 20);
		const centerSeconds = (503_000 * 0.99 - 3000) / 1e6;
		expect(drifted[0]).toBeCloseTo(Math.cos(centerSeconds / 2), 6);
		expect(drifted[3]).toBeCloseTo(Math.sin(centerSeconds / 2), 6);
	} finally {
		value.free();
	}
});

const testRuntimeParams: NonNullable<StabilizerSessionPayload["lastParams"]> = {
	mode: "offline",
	fusionMethod: 1,
	gravityAssist: false,
	smoothingMethod: 10,
	smoothness: 0.5,
	perAxis: false,
	smoothnessPitch: 0.5,
	smoothnessYaw: 0.5,
	smoothnessRoll: 0.5,
	fov: 1,
	lensCorrectionAmount: 1,
	width: 64,
	height: 48,
	fps: 30,
	duration: 2,
	rollingShutterEnabled: true,
	frameReadoutTime: readoutTimeMs,
	frameReadoutDirection: "top-to-bottom",
	syncOffset: 3,
	liveviewLimitPitch: 5,
	liveviewLimitYaw: 5,
	liveviewLimitRoll: 5,
};

test("a persisted session without an anchor keeps its original query time", () => {
	const value = engine();
	const payload: StabilizerSessionPayload = {
		engine: value,
		exposureTrack: [],
		lastParams: testRuntimeParams,
	};
	try {
		const expected = value.get_correction_quaternion(
			timestampUs,
			readoutTimeMs,
			0,
		);
		near(
			sessionGetCorrection(payload, timestampUs, { readoutTimeMs }),
			expected,
		);

		const initial = payload.lastParams;
		if (!initial) throw new Error("Expected an initialized pose session");
		expect(() => value.smooth(9, new Float64Array([0.5]))).toThrow();
	} finally {
		value.free();
	}
});

test("start, center and end timestamps reproduce the same fixed-pose frame and sensor rows", () => {
	const value = engine();
	value.smooth(3, Float64Array.of(0, 0, 0));
	value.set_sync_offset(3);
	const centerUs = 700_000;
	const endUs = centerUs + readoutTimeMs * 500;
	const expected = value.get_frame_transform(endUs, 0);
	const source = value.getSourceOrientation(centerUs, 0);
	try {
		for (const [anchor, pts] of [
			["readout-start", centerUs - readoutTimeMs * 500],
			["readout-center", centerUs],
			["readout-end", endUs],
		] as const) {
			const payload: StabilizerSessionPayload = {
				engine: value,
				exposureTrack: [],
				frameTimestampAnchor: anchor,
				lastParams: testRuntimeParams,
			};
			near(sessionGetFrameTransform(payload, pts), expected);
			near(
				sessionGetSourceOrientation(payload, pts, { readoutTimeMs }),
				source,
			);
			for (const direction of [0, 1, 2, 3]) {
				near(
					sessionGetRollingShutterCorrections(payload, pts, {
						readoutTimeMs,
						direction,
						sampleCount: 5,
					}),
					value.get_rolling_shutter_corrections(
						endUs,
						readoutTimeMs,
						direction,
						5,
						0,
					),
				);
			}
			near(
				sessionGetSourceOrientation(payload, pts, { readoutTimeMs: 0 }),
				source,
			);
		}
	} finally {
		value.free();
	}
});

for (const residualMs of [0, 3]) {
	test(`OSV readout addition with residual ${residualMs} matches legacy residual minus readout`, () => {
		const current = engine();
		const legacy = engine();
		const payload: StabilizerSessionPayload = {
			engine: current,
			exposureTrack: [],
			isOsv: true,
			lastParams: {
				mode: "offline",
				fusionMethod: 1,
				gravityAssist: false,
				smoothingMethod: 10,
				smoothness: 0.5,
				perAxis: false,
				smoothnessPitch: 0.5,
				smoothnessYaw: 0.5,
				smoothnessRoll: 0.5,
				fov: 1,
				lensCorrectionAmount: 1,
				width: 64,
				height: 48,
				fps: 30,
				duration: 2,
				rollingShutterEnabled: true,
				frameReadoutTime: readoutTimeMs,
				frameReadoutDirection: "top-to-bottom",
				syncOffset: residualMs,
				liveviewLimitPitch: 5,
				liveviewLimitYaw: 5,
				liveviewLimitRoll: 5,
			},
		};
		try {
			current.set_sync_offset(residualMs);
			legacy.set_sync_offset(residualMs - readoutTimeMs);
			const expected = legacy.get_correction_quaternion(
				timestampUs,
				readoutTimeMs,
				0,
			);
			near(
				sessionGetCorrection(payload, timestampUs, { readoutTimeMs }),
				expected,
			);
			for (const direction of [0, 1, 2, 3]) {
				for (const target of ["smoothed", "frame-center"] as const) {
					const options = { readoutTimeMs, direction, sampleCount: 17, target };
					const rows =
						target === "smoothed"
							? legacy.get_rolling_shutter_corrections(
									timestampUs,
									readoutTimeMs,
									direction,
									17,
									0,
								)
							: legacy.get_rolling_shutter_corrections_to_frame_center(
									timestampUs,
									readoutTimeMs,
									direction,
									17,
									0,
								);
					near(
						sessionGetRollingShutterCorrections(payload, timestampUs, options),
						rows,
					);
				}
			}
			near(
				sessionGetFrameTransform(payload, timestampUs),
				legacy.get_frame_transform(timestampUs, 0),
			);
			legacy.set_sync_offset(residualMs);
			const unchanged = legacy.get_correction_quaternion(
				timestampUs,
				readoutTimeMs,
				0,
			);
			expect(
				Math.max(...expected.map((v, i) => Math.abs(v - unchanged[i]))),
			).toBeGreaterThan(0.001);
			near(
				sessionGetCorrection(
					{ engine: legacy, exposureTrack: [] },
					timestampUs,
					{ readoutTimeMs },
				),
				unchanged,
			);
		} finally {
			current.free();
			legacy.free();
		}
	});
}
