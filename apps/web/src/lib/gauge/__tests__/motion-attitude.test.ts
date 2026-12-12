import { describe, expect, spyOn, test } from "bun:test";
import { EditorCore } from "@/core";
import { TimelineManager } from "@/core/managers/timeline-manager";
import { buildGaugeElement } from "@/lib/timeline/element-utils";
import type { GaugeElement, SceneTracks } from "@/lib/timeline";
import { mediaTimeFromSeconds, ZERO_MEDIA_TIME } from "@/lib/wasm";
import { sceneWithTracks, videoElement } from "@/test-utils/factories";
import {
	hasMotionAttitudeData,
	replaceLegacyGlobe,
	stabilizationDeltaInFrd,
	resolveMotionAttitudeProps,
} from "../motion-attitude";

describe("motion attitude settings", () => {
	test("identity observer angles are used when no saved view is provided", () => {
		const settings = resolveMotionAttitudeProps();
		expect(settings.observerYaw).toBe(0);
		expect(settings.observerPitch).toBe(-25);
	});
	test("normalizes restored invalid settings without discarding valid custom appearance", () => {
		const settings = resolveMotionAttitudeProps({
			observerYaw: -725,
			observerPitch: 120,
			observerZoom: Number.NaN,
			axisXColor: "#12abef80",
			axisYColor: "red",
			showX: false,
			showLabels: false,
			centerShape: "cube",
		});
		expect(settings.observerYaw).toBe(-5);
		expect(settings.observerPitch).toBe(89);
		expect(settings.observerZoom).toBe(1);
		expect(settings.axisXColor).toBe("#12abef80");
		expect(settings.axisYColor).toMatch(/^#[\da-f]{6}$/i);
		expect(settings.showX).toBe(false);
		expect(settings.showLabels).toBe(false);
		expect(settings.centerShape).toBe("cube");
		expect(
			resolveMotionAttitudeProps({ centerShape: "helmet" }).centerShape,
		).toBe("helmet");
		expect(resolveMotionAttitudeProps({ observerZoom: 100 }).observerZoom).toBe(
			2.5,
		);
		expect(resolveMotionAttitudeProps({ observerZoom: -1 }).observerZoom).toBe(
			0.5,
		);
	});
	test("relative correction is expressed in FRD body axes, not producer axes", () => {
		const half = Math.SQRT1_2;
		const [w, x, y, z] =
			stabilizationDeltaInFrd([half, half, 0, 0], {
				referenceToNed: [1, 0, 0, 0],
				bodyFromFrd: [0, 0, 0, 1],
			}) ?? [];
		expect(w).toBeCloseTo(half);
		expect(x).toBeCloseTo(-half);
		expect(y).toBeCloseTo(0);
		expect(z).toBeCloseTo(0);
		expect(
			stabilizationDeltaInFrd([0, 0, 0, 0], {
				referenceToNed: [1, 0, 0, 0],
				bodyFromFrd: [1, 0, 0, 0],
			}),
		).toBeNull();
	});

	test("motion availability does not require GPS and never mistakes a stabilization target for source pose", () => {
		expect(
			hasMotionAttitudeData({ gps: { hasGps: false }, gyro: { hasImu: true } }),
		).toBe(true);
		expect(hasMotionAttitudeData({ gyro: { hasQuaternions: true } })).toBe(
			true,
		);
		expect(
			hasMotionAttitudeData({ gyro: { hasCurrentOrientations: true } }),
		).toBe(true);
		expect(
			hasMotionAttitudeData({ gyro: { hasStabilizationTargets: true } }),
		).toBe(false);
		expect(hasMotionAttitudeData({ gps: { hasGps: true } })).toBe(false);
	});

	test("legacy replacement preserves serialized timing, 2D placement and explicit source", () => {
		const legacy: GaugeElement = {
			...buildGaugeElement({
				gaugeId: "panorama-globe",
				startTime: mediaTimeFromSeconds({ seconds: 3 }),
				sourceElementId: "source-video",
				mediaId: "source-media",
			}),
			id: "legacy",
			params: {
				"transform.positionX": 0.25,
				"transform.rotate": 12,
				opacity: 0.7,
			},
			props: { globeYaw: 67, globeZoom: 1.4 },
		};
		const replacement = replaceLegacyGlobe(legacy);
		expect(replacement).toMatchObject({
			id: legacy.id,
			sourceElementId: legacy.sourceElementId,
			mediaId: legacy.mediaId,
			startTime: legacy.startTime,
			duration: legacy.duration,
			trimStart: legacy.trimStart,
			trimEnd: legacy.trimEnd,
			params: legacy.params,
		});
		expect(replacement.gaugeId).toBe("motion-attitude");
		expect(replacement.props?.globeYaw).toBeUndefined();
		expect(replacement.bindings).toEqual({});
		expect(legacy.gaugeId).toBe("panorama-globe");
		expect(legacy.props?.globeYaw).toBe(67);
	});
});
