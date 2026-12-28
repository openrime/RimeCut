import { expect, test } from "bun:test";
import { ROTATED_SEAM_ENABLED } from "./rotated-seam-build";
import {
	getOpticalSeamNormal,
	initializePanoramaCameraGeometry,
	packDirectParams,
} from "./panorama-direct-shader";
import { directPanoramaStitchProvider } from "./adapter";
import { getCalibration } from "@rimecut/panorama-contract";
import type { DualLensCalibration } from "@rimecut/media-telemetry";
import { packDirectCalibration } from "./panorama-direct-shader";

await initializePanoramaCameraGeometry();

function calibration() {
	const p = new Array<number>(102).fill(0);
	p[0] = 3;
	p.splice(38, 9, 1, 0, 0, 0, 1, 0, 0, 0, 1);
	const a = (5 * Math.PI) / 180;
	p.splice(
		47,
		9,
		-Math.cos(a),
		0,
		Math.sin(a),
		0,
		1,
		0,
		-Math.sin(a),
		0,
		-Math.cos(a),
	);
	return p;
}
const desc = {
	mode: "erp" as const,
	fov: 360,
	distortion: 0,
	pan: 0,
	tilt: 0,
	roll: 0,
};

test("a caller can request the optical seam without changing Direct defaults", () => {
	const p = calibration();
	const original = getOpticalSeamNormal(p);
	const n = getOpticalSeamNormal(p, true);
	const halfTilt = (2.5 * Math.PI) / 180;
	expect(n[0]).toBeCloseTo(-Math.sin(halfTilt), 12);
	expect(n[1]).toBe(0);
	expect(n[2]).toBeCloseTo(Math.cos(halfTilt), 12);
	expect(getOpticalSeamNormal(p)).toEqual(original);
	p[38] = 1.01;
	expect(getOpticalSeamNormal(p, true)).toEqual([0, 0, 0]);
});

test("build flag, final projection gate and calibration update invalidate together", () => {
	expect(ROTATED_SEAM_ENABLED).toBe(process.env.ROTATED_SEAM === "1");
	const p = calibration();
	const original = [...p];
	const n = getOpticalSeamNormal(p);
	if (ROTATED_SEAM_ENABLED) {
		expect(n[0]).toBeCloseTo(-Math.sin((2.5 * Math.PI) / 180), 10);
		expect(n[2]).toBeCloseTo(Math.cos((2.5 * Math.PI) / 180), 10);
	} else expect(n).toEqual([0, 0, 0]);
	expect(p).toEqual(original);
	p[38] = 1 + 0.5e-6;
	expect(getOpticalSeamNormal(p)).toEqual(n);
	p[38] = 1 + 2e-6;
	expect(getOpticalSeamNormal(p)).toEqual([0, 0, 0]);
	p[38] = 1;
	expect(getOpticalSeamNormal(p)).toEqual(n);
	p.splice(47, 9, -1, 0, 0, 0, 1, 0, 0, 0, -1);
	getOpticalSeamNormal(p).forEach((v, i) => {
		expect(v).toBeCloseTo(ROTATED_SEAM_ENABLED && i === 2 ? 1 : 0, 12);
	});
});

test("only reserved mask uniforms change; source calibration, EIS and RS stay identical", () => {
	const p = calibration();
	const input = {
		desc,
		stabQuat: [1, 0, 0, 0] as const,
		rsCorrections: [1, 0, 0, 0],
		rsOffset: 102,
		rsAxis: 1,
	};
	const before = packDirectParams(input);
	const after = packDirectParams({ ...input, calibration: p });
	expect(after.length).toBe(20);
	expect(after.slice(0, 17)).toEqual(before.slice(0, 17));
	expect(after.slice(17)).toEqual(getOpticalSeamNormal(p));
	const passes = directPanoramaStitchProvider.buildStitchPasses(desc, {
		kind: "mei",
		packed: p,
	});
	expect(passes[0].packedCalibration).toBe(p);
	expect(passes[0].packedParams?.slice(17)).toEqual(getOpticalSeamNormal(p));
});

test("published MEI projection overrides determine eligibility after adaptation", () => {
	const lens = {
		fx: 1000,
		fy: 1000,
		cx: 1000,
		cy: 1000,
		xi: 1,
		calibWidth: 2000,
		calibHeight: 2000,
		radialDistortion: [],
		tangentialDistortion: [],
	};
	const source: DualLensCalibration = {
		projectionModel: "mei",
		primary: lens,
		secondary: lens,
		secondaryToPrimaryQ: [1, 0, 0, 0],
		projectionRotations: {
			primary: [1, 0, 0, 0],
			secondary: [Math.sin(0.01), 0, Math.cos(0.01), 0],
		},
	};
	const pack = (value: DualLensCalibration) =>
		packDirectCalibration({
			model: "mei",
			value: getCalibration(undefined, value),
			source: value,
		});
	const eligible = getOpticalSeamNormal(pack(source));
	expect(eligible[2]).toBeCloseTo(
		ROTATED_SEAM_ENABLED ? Math.cos(0.01) : 0,
		10,
	);
	const sourceRotations = source.projectionRotations;
	if (!sourceRotations) throw new Error("missing projection rotation fixture");
	const changed = {
		...source,
		projectionRotations: {
			primary: [Math.cos(0.1), Math.sin(0.1), 0, 0] as const,
			secondary: sourceRotations.secondary,
		},
	};
	expect(getOpticalSeamNormal(pack(changed))).toEqual([0, 0, 0]);
	expect(getOpticalSeamNormal(pack(source))).toEqual(eligible);
});

test("combined tilt and roll follow physical optical axes, independent of camera-local twist", () => {
	const p = calibration();
	const axis = [Math.SQRT1_2, 0, Math.SQRT1_2];
	const t = (5 * Math.PI) / 180,
		c = Math.cos(t),
		sn = Math.sin(t),
		u = 1 - c;
	const [x, y, z] = axis;
	const d = [
		c + x * x * u,
		y * x * u + z * sn,
		z * x * u - y * sn,
		x * y * u - z * sn,
		c + y * y * u,
		z * y * u + x * sn,
		x * z * u + y * sn,
		y * z * u - x * sn,
		c + z * z * u,
	];
	p.splice(47, 9, ...d.map((v, i) => v * (i % 3 === 1 ? 1 : -1)));
	const n = getOpticalSeamNormal(p);
	const delta = [-p[49], -p[52], 1 - p[55]];
	const size = Math.hypot(...delta);
	n.forEach((v, i) => {
		expect(v).toBeCloseTo(ROTATED_SEAM_ENABLED ? delta[i] / size : 0, 12);
	});
	const rolled = [...p],
		r = (4 * Math.PI) / 180;
	for (let col = 0; col < 3; col++) {
		rolled[47 + 3 * col] =
			Math.cos(r) * p[47 + 3 * col] - Math.sin(r) * p[48 + 3 * col];
		rolled[48 + 3 * col] =
			Math.sin(r) * p[47 + 3 * col] + Math.cos(r) * p[48 + 3 * col];
	}
	expect(getOpticalSeamNormal(rolled)).toEqual(n);
});
