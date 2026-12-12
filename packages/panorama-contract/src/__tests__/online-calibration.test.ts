import { describe, expect, test } from "bun:test";
import type {
	DualLensCalibration,
	PerLensCalibration,
} from "@rimecut/media-telemetry";
import {
	ONLINE_CALIBRATION_CAPABILITY,
	getEffectivePanoramaCalibration,
	getOnlinePanoramaCalibration,
	getOriginalPanoramaCalibration,
	isDualLensCalibration,
	isOnlineCalibrationSourceSupported,
	type OnlinePanoramaCalibration,
} from "../online-calibration";

const lens: PerLensCalibration = {
	fx: 1000,
	fy: 1000,
	cx: 500,
	cy: 500,
	xi: 0,
	radialDistortion: [0, 0, 0],
	tangentialDistortion: [0, 0],
	calibWidth: 1000,
	calibHeight: 1000,
};

const source: DualLensCalibration = {
	projectionModel: "mei",
	primary: lens,
	secondary: lens,
	secondaryToPrimaryQ: [1, 0, 0, 0],
};

function onlineResult(
	calibration: DualLensCalibration,
): OnlinePanoramaCalibration {
	return {
		version: 1,
		calibration,
		updatedAt: 1,
		sourceTime: 2,
		algorithmId: "test/v1",
	};
}

describe("online calibration source support", () => {
	test("does not treat empty or malformed extensions as unrestricted support", () => {
		const source = { kind: "native-path", path: "clip.rimv" } as const;
		for (const extensions of [[], [""], ["."], ["rimv"], ["*"]]) {
			expect(isOnlineCalibrationSourceSupported(source, extensions)).toBe(
				false,
			);
		}
		expect(isOnlineCalibrationSourceSupported(source, [".RIMV"])).toBe(true);
	});

	test("uses content display names before an opaque or misleading URI", () => {
		expect(
			isOnlineCalibrationSourceSupported(
				{
					kind: "content-uri",
					capabilityId: "test-grant",
					grantDisposition: "persisted",
					uri: "content://media/clip.rimv",
					displayName: "clip.insv",
				},
				[".rimv"],
			),
		).toBe(false);
		expect(
			isOnlineCalibrationSourceSupported(
				{
					kind: "content-uri",
					capabilityId: "test-grant",
					grantDisposition: "persisted",
					uri: "content://media/123",
					displayName: "clip.RIMV",
				},
				[".rimv"],
			),
		).toBe(true);
	});
});

describe("online panorama calibration metadata", () => {
	test("keeps the public capability id stable", () => {
		expect(ONLINE_CALIBRATION_CAPABILITY).toBe(
			"compute.panorama.online-calibration/v1",
		);
	});

	test("roundtrips complete poses and explicit production rotations in project metadata", () => {
		const calibration: DualLensCalibration = {
			...source,
			coordinateFingerprintStatic: true,
			primaryWorldToCameraQ: [1, 0, 0, 0],
			secondaryWorldToCameraQ: [0, 0, 1, 0],
			primaryWorldToCameraT: [1, 2, 3],
			secondaryWorldToCameraT: [-1, 2, -3.2],
			projectionRotations: {
				primary: [1, 0, 0, 0],
				secondary: [0, 0, 1, 0],
			},
		};
		const asset = JSON.parse(
			JSON.stringify({ onlinePanoramaCalibration: onlineResult(calibration) }),
		) as Record<string, unknown>;

		expect(getOnlinePanoramaCalibration(asset)?.calibration).toEqual(
			calibration,
		);
		expect(getEffectivePanoramaCalibration(asset)).toEqual(calibration);

		const online = asset.onlinePanoramaCalibration as {
			calibration: { secondaryWorldToCameraT: number[] };
		};
		online.calibration.secondaryWorldToCameraT = [1, 2];
		expect(getOnlinePanoramaCalibration(asset)).toBeUndefined();
		expect(
			isDualLensCalibration({
				...calibration,
				projectionRotations: {
					primary: [2, 0, 0, 0],
					secondary: [1, 0, 0, 0],
				},
			}),
		).toBe(false);
	});

	test("prefers a valid project result and falls back to source when corrupt", () => {
		const calibrated = { ...source, primary: { ...lens, fx: 1100 } };
		const online = onlineResult(calibrated);
		const asset = {
			gyro: { dualLensCalibration: source },
			onlinePanoramaCalibration: online,
		};

		expect(isDualLensCalibration(source)).toBe(true);
		expect(getOriginalPanoramaCalibration(asset)).toEqual(source);
		expect(getOnlinePanoramaCalibration(asset)).toEqual(online);
		expect(getEffectivePanoramaCalibration(asset)).toEqual(calibrated);
		expect(getEffectivePanoramaCalibration(structuredClone(asset))).toEqual(
			calibrated,
		);
		expect(
			getOnlinePanoramaCalibration({
				...asset,
				onlinePanoramaCalibration: { ...online, version: 2 },
			}),
		).toBeUndefined();
		expect(
			getEffectivePanoramaCalibration({
				...asset,
				onlinePanoramaCalibration: { ...online, version: 2 },
			}),
		).toEqual(source);
		expect(
			getEffectivePanoramaCalibration({
				...asset,
				onlinePanoramaCalibration: {
					...online,
					calibration: { ...calibrated, primary: { ...lens, fx: NaN } },
				},
			}),
		).toEqual(source);
	});

	test("rejects malformed lens, pose and coordinate values", () => {
		expect(
			isDualLensCalibration({ ...source, primary: { ...lens, fx: 0 } }),
		).toBe(false);
		expect(
			isDualLensCalibration({ ...source, secondaryToPrimaryQ: [2, 0, 0, 0] }),
		).toBe(false);
		expect(
			isDualLensCalibration({
				...source,
				projectionModel: { toString: () => "mei" },
			}),
		).toBe(false);
		expect(
			isDualLensCalibration({ ...source, coordinateFingerprintStatic: "yes" }),
		).toBe(false);
		expect(
			isDualLensCalibration({
				...source,
				primaryWorldToCameraT: [1, 2],
			}),
		).toBe(false);
		expect(
			isDualLensCalibration({
				...source,
				secondaryWorldToCameraT: [1, Number.NaN, 3],
			}),
		).toBe(false);
		expect(
			isDualLensCalibration({
				...source,
				projectionRotations: { primary: [1, 0, 0, 0] },
			}),
		).toBe(false);
		expect(isDualLensCalibration({ ...source, targetBasis: [1, 0, 0] })).toBe(
			false,
		);
		const sparseDistortion = new Array<number>(3);
		sparseDistortion[0] = 0;
		sparseDistortion[2] = 0;
		expect(
			isDualLensCalibration({
				...source,
				primary: { ...lens, radialDistortion: sparseDistortion },
			}),
		).toBe(false);
	});

	test("requires an alpha value on both lenses for double-sphere calibration", () => {
		const doubleSphere = {
			...source,
			projectionModel: "double-sphere" as const,
			primary: { ...lens, alpha: 0.5 },
			secondary: { ...lens, alpha: 0.5 },
		};
		expect(isDualLensCalibration(doubleSphere)).toBe(true);
		expect(
			isDualLensCalibration({
				...doubleSphere,
				secondary: { ...lens, alpha: undefined },
			}),
		).toBe(false);
	});

	test("rejects incomplete or unversioned online results without hiding source calibration", () => {
		const asset = {
			gyro: { dualLensCalibration: source },
			onlinePanoramaCalibration: onlineResult(source),
		};
		for (const invalid of [
			{ ...onlineResult(source), version: 2 },
			{ ...onlineResult(source), updatedAt: Number.NaN },
			{ ...onlineResult(source), sourceTime: -1 },
			{ ...onlineResult(source), algorithmId: "" },
			{ ...onlineResult(source), calibration: undefined },
		]) {
			expect(
				getOnlinePanoramaCalibration({ onlinePanoramaCalibration: invalid }),
			).toBeUndefined();
			expect(
				getEffectivePanoramaCalibration({
					...asset,
					onlinePanoramaCalibration: invalid,
				}),
			).toEqual(source);
		}
		expect(getEffectivePanoramaCalibration({})).toBeUndefined();
	});
});
