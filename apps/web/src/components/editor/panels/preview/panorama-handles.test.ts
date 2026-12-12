import { describe, expect, test } from "bun:test";
import type { MovementRange } from "@rimecut/api";
import { alignPanoramaPose, dragPanoramaPose } from "@/lib/wasm/panorama";
import type { Transform } from "@/lib/rendering";
import { outputCameraDirection } from "rimecut-wasm";
import {
	mat3Mul,
	mat3Transpose,
	poseToMatrix,
} from "@/services/renderer/globe-math";
import {
	getPanoramaMovementOwnedAxes,
	interpolatePanoramaHandoff,
	panoramaCanvasPointToUv,
} from "./panorama-drag";

const identityTransform: Transform = {
	position: { x: 0, y: 0 },
	rotate: 0,
	scaleX: 1,
	scaleY: 1,
};

function movementWithChannels(
	channels: Record<string, MovementRange["channels"][string]>,
): MovementRange {
	return {
		id: "movement-1",
		presetId: "preset-1",
		label: "Pan",
		startTime: 0,
		duration: 120_000,
		curveStart: 0,
		curveEnd: 1,
		channels,
		params: {},
	};
}

describe("panorama canvas mapping", () => {
	test("inverts the displayed clip transform", () => {
		expect(
			panoramaCanvasPointToUv({
				point: { x: 960, y: 540 },
				canvasSize: { width: 1920, height: 1080 },
				transform: identityTransform,
			}),
		).toEqual([0.5, 0.5]);

		const translated = panoramaCanvasPointToUv({
			point: { x: 1056, y: 540 },
			canvasSize: { width: 1920, height: 1080 },
			transform: { ...identityTransform, position: { x: 96, y: 0 } },
		});
		expect(translated?.[0]).toBeCloseTo(0.5);
		expect(translated?.[1]).toBeCloseTo(0.5);
	});

	test("keeps mirrored clips mapped instead of rejecting them", () => {
		const point = { x: 480, y: 540 };
		const plain = panoramaCanvasPointToUv({
			point,
			canvasSize: { width: 1920, height: 1080 },
			transform: identityTransform,
		});
		const mirrored = panoramaCanvasPointToUv({
			point,
			canvasSize: { width: 1920, height: 1080 },
			transform: { ...identityTransform, scaleX: -1 },
		});
		expect(plain?.[0]).toBeCloseTo(0.25);
		expect(mirrored?.[0]).toBeCloseTo(0.75);
	});

	test("rejects points outside the output and degenerate transforms", () => {
		expect(
			panoramaCanvasPointToUv({
				point: { x: -1, y: 540 },
				canvasSize: { width: 1920, height: 1080 },
				transform: identityTransform,
			}),
		).toBeNull();
		expect(
			panoramaCanvasPointToUv({
				point: { x: 0, y: 0 },
				canvasSize: { width: 1920, height: 1080 },
				transform: { ...identityTransform, scaleX: 0 },
			}),
		).toBeNull();
	});

	test("inverts a rotated clip transform", () => {
		// q = (0.25, 0.1) -> offset (480, 108); R(90deg) maps it to (-108, 480),
		// so the on-canvas point is (852, 1020).
		const uv = panoramaCanvasPointToUv({
			point: { x: 852, y: 1020 },
			canvasSize: { width: 1920, height: 1080 },
			transform: { ...identityTransform, rotate: 90 },
		});
		expect(uv?.[0]).toBeCloseTo(0.75);
		expect(uv?.[1]).toBeCloseTo(0.6);
	});
});

describe("panorama playback handoff", () => {
	test("follows the live computed camera", () => {
		expect(
			interpolatePanoramaHandoff({
				initial: 10,
				liveTarget: 50,
				progress: 0.5,
			}),
		).toBe(30);
		expect(
			interpolatePanoramaHandoff({
				initial: 10,
				liveTarget: 90,
				progress: 0.5,
			}),
		).toBe(50);
	});

	test("aligns targets continuously through the angle seam", () => {
		let previous = { pan: 0, tilt: 0, roll: 0 };
		const targets = [170, 179, -179, -170];
		const aligned = targets.map((pan) => {
			previous = alignPanoramaPose({
				adapter: { panDirection: 1 },
				target: { pan, tilt: 0, roll: 0 },
				reference: previous,
			});
			return previous.pan;
		});
		expect(aligned[0]).toBeCloseTo(170);
		expect(aligned[1]).toBeCloseTo(179);
		expect(aligned[2]).toBeCloseTo(181);
		expect(aligned[3]).toBeCloseTo(190);
		expect(
			interpolatePanoramaHandoff({
				initial: 0,
				liveTarget: aligned[3],
				progress: 0.5,
			}),
		).toBeCloseTo(95);
	});

	test("aligns equivalent branches by matrix, not by component wrapping", () => {
		const reference = { pan: 10, tilt: 30, roll: 10 };
		// Same rotation expressed through the opposite branch.
		const aligned = alignPanoramaPose({
			adapter: { panDirection: 1 },
			target: { pan: 190, tilt: 150, roll: 190 },
			reference,
		});
		expect(aligned.pan).toBeCloseTo(reference.pan, 6);
		expect(aligned.tilt).toBeCloseTo(reference.tilt, 6);
		expect(aligned.roll).toBeCloseTo(reference.roll, 6);
	});
});

describe("panorama drag contract", () => {
	test("screen drag preserves roll in the public pose contract", () => {
		const adapter = { panDirection: 1 };
		const pose = { pan: 720, tilt: 0, roll: 90 };
		const drag = dragPanoramaPose({
			camera: {
				erp: false,
				fov: 120,
				distortion: 1,
				aspect: 16 / 9,
			},
			pose,
			adapter,
			delta: { from: [0.5, 0.5], to: [0.55, 0.5] },
		});
		expect(drag.status).toBe("pose");
		expect(drag.pose?.pan).toBeCloseTo(720, 3);
		expect(Math.abs(drag.pose?.tilt ?? 0)).toBeGreaterThan(1);
		expect(drag.pose?.roll).toBeCloseTo(90, 8);
	});

	test("continuous pitch crosses both poles and reverses without losing turns", () => {
		const camera = { erp: false, fov: 120, distortion: 0.5, aspect: 16 / 9 };
		for (const tilt of [-89, 89, 809]) {
			const initial = { pan: 743, tilt, roll: 0 };
			const to: [number, number] = [0.5, tilt < 0 ? 0.55 : 0.45];
			const first = dragPanoramaPose({
				camera,
				pose: initial,
				adapter: { panDirection: 1 },
				delta: { from: [0.5, 0.5], to },
			});
			if (!first.pose) throw new Error("Expected a cross-pole pose");
			expect(Math.abs(first.pose.tilt - tilt)).toBeGreaterThan(1);
			expect(first.pose.pan).toBeCloseTo(initial.pan, 8);
			expect(first.pose.roll).toBeCloseTo(initial.roll, 8);
			const reverse = dragPanoramaPose({
				camera,
				pose: initial,
				adapter: { panDirection: 1 },
				delta: { from: [0.5, 0.5], to: [0.5, 0.5] },
			});
			expect(reverse.pose?.pan).toBeCloseTo(initial.pan, 8);
			expect(reverse.pose?.tilt).toBeCloseTo(initial.tilt, 8);
			expect(reverse.pose?.roll).toBeCloseTo(initial.roll, 8);
		}
	});

	test("pitch intent uses the vertical ruler independently of grabbed X and current pitch", () => {
		const camera = {
			erp: false,
			fov: 311.26221411633003,
			distortion: 1,
			aspect: 16 / 9,
		};
		const local = outputCameraDirection(
			false,
			camera.fov,
			camera.distortion,
			camera.aspect,
			0.5,
			0.38,
			false,
		);
		if (!local) throw new Error("Expected ruler direction");
		const expected = (-Math.atan2(local[1], local[2]) * 180) / Math.PI;
		for (const tilt of [-810, -90, 25, 80, 90, 100, 150, 809])
			for (const u of [0.05, 0.5, 0.65, 0.95]) {
				const anchor = { pan: 743, tilt, roll: 0 };
				const result = dragPanoramaPose({
					camera,
					pose: anchor,
					adapter: { panDirection: 1 },
					delta: { from: [u, 0.5], to: [u, 0.38] },
				});
				if (!result.pose) throw new Error("Expected pitch pose");
				expect(result.pose.pan).toBe(anchor.pan);
				expect(result.pose.roll).toBe(anchor.roll);
				expect(result.pose.tilt - tilt).toBeCloseTo(expected, 9);
				expect(result.pose.tilt).toBeGreaterThan(tilt);
			}
	});

	test("near-pole drag preserves the actual screen orientation, including micro-offset grabs", () => {
		for (const tilt of [
			-91, -90.001, -90, -89, 85, 89, 89.999, 90, 90.001, 91, 95, 269, 809,
		]) {
			for (const roll of [0, 45, 90, 180, 720.123456]) {
				for (const panDirection of [-1, 1]) {
					const preView = [-1, 0, 0, 0, 1, 0, 0, 0, 1];
					const initial = { pan: 743, tilt, roll };
					for (const from of [
						[0.5, 0.5],
						[0.500001, 0.5],
						[0.65, 0.55],
					] as [number, number][]) {
						const to: [number, number] = [from[0] + 0.01, from[1] - 0.01];
						const result = dragPanoramaPose({
							camera: { erp: false, fov: 120, distortion: 0.5, aspect: 16 / 9 },
							pose: initial,
							adapter: { panDirection, preView },
							delta: { from, to },
						});
						if (!result.pose) throw new Error("Expected pole pose");
						expect(result.pose.roll).toBe(roll);
						expect(result.pose.pan).toBe(initial.pan);
						const oldView = mat3Mul(
							poseToMatrix(initial, panDirection),
							preView,
						);
						const newView = mat3Mul(
							poseToMatrix(result.pose, panDirection),
							preView,
						);
						const relative = mat3Mul(mat3Transpose(oldView), newView);
						const twist = Math.atan2(
							relative[1] - relative[3],
							relative[0] + relative[4],
						);
						expect(Math.abs(twist)).toBeLessThan(1e-9);
						expect(Math.abs(result.pose.tilt - tilt)).toBeLessThan(5);
					}
				}
			}
		}
	});
});

describe("panorama movement ownership", () => {
	test("ownership covers every declared channel, including fov", () => {
		const movements = [
			movementWithChannels({
				"panorama.pan": [],
				"panorama.fov": [],
			}),
		];
		expect(
			getPanoramaMovementOwnedAxes({
				movements,
				axes: ["pan", "tilt", "roll"],
			}),
		).toEqual(["pan"]);
		expect(
			getPanoramaMovementOwnedAxes({ movements, axes: ["fov", "roll"] }),
		).toEqual(["fov"]);
		expect(
			getPanoramaMovementOwnedAxes({ movements: undefined, axes: ["fov"] }),
		).toEqual([]);
	});
});
