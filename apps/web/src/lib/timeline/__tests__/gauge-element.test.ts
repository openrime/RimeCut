import { describe, expect, test } from "bun:test";
import { buildGaugeElement } from "../element-utils";
import { DEFAULT_NEW_ELEMENT_DURATION } from "../creation";
import { mediaTimeFromSeconds, ZERO_MEDIA_TIME } from "@/lib/wasm";
import {
	VISUAL_ELEMENT_TYPES,
	type GraphicTrack,
	type GaugeElement,
	type TimelineElement,
} from "../types";

describe("buildGaugeElement", () => {
	test("builds gauge element with catalog defaults and sticker-aligned timeline fields", () => {
		const element = buildGaugeElement({
			gaugeId: "gauge-speed",
			startTime: mediaTimeFromSeconds({ seconds: 120 }),
		});

		expect(element.type).toBe("gauge");
		expect(element.gaugeId).toBe("gauge-speed");
		expect(element.bindings).toEqual({ value: "speed" });
		expect(element.unitSystem).toBe("metric");
		expect(element.duration).toBe(DEFAULT_NEW_ELEMENT_DURATION);
		expect(Number(element.startTime)).toBe(120 * 120_000);
		expect(Number(element.trimStart)).toBe(0);
		expect(Number(element.trimEnd)).toBe(0);
		expect(element.params["transform.scaleX"]).toBe(1);
		expect(element.params["transform.scaleY"]).toBe(1);
		expect(element.params.opacity).toBe(1);
		expect(typeof element.params.blendMode).toBe("string");
	});

	test("accepts explicit source anchor and overrides", () => {
		const element = buildGaugeElement({
			gaugeId: "gauge-compass",
			startTime: ZERO_MEDIA_TIME,
			sourceElementId: "video-1",
			mediaId: "asset-1",
			bindings: { value: "view-pan", fix: "gps-fix" },
			props: { dp: 0 },
			unitSystem: "imperial",
			name: "Compass",
		});

		expect(element.name).toBe("Compass");
		expect(element.sourceElementId).toBe("video-1");
		expect(element.mediaId).toBe("asset-1");
		expect(element.bindings).toEqual({ value: "view-pan", fix: "gps-fix" });
		expect(element.props).toEqual({ dp: 0 });
		expect(element.unitSystem).toBe("imperial");
	});

	test("name derives from gaugeId when not provided", () => {
		const element = buildGaugeElement({
			gaugeId: "gauge-speed",
			startTime: ZERO_MEDIA_TIME,
		});
		expect(element.name).toBe("speed");
	});

	test("motion attitude can be created unbound and preserves explicit source and custom settings", () => {
		const unbound = buildGaugeElement({
			gaugeId: "motion-attitude",
			startTime: ZERO_MEDIA_TIME,
		});
		expect(unbound.sourceElementId).toBeUndefined();
		expect(unbound.bindings).toEqual({});
		const bound = buildGaugeElement({
			gaugeId: "motion-attitude",
			startTime: ZERO_MEDIA_TIME,
			sourceElementId: "ordinary-video",
			mediaId: "video-with-imu-no-gps",
			props: { observerYaw: -70, showX: false, axisZColor: "#abcdef" },
		});
		expect(bound.sourceElementId).toBe("ordinary-video");
		expect(bound.mediaId).toBe("video-with-imu-no-gps");
		expect(bound.props).toMatchObject({
			observerYaw: -70,
			showX: false,
			axisZColor: "#abcdef",
		});
	});

	test("relative motion gauge keeps its dedicated ID and observer defaults", () => {
		const gauge = buildGaugeElement({
			gaugeId: "motion-relative",
			startTime: ZERO_MEDIA_TIME,
			sourceElementId: "camera",
		});
		expect(gauge.gaugeId).toBe("motion-relative");
		expect(gauge.bindings).toEqual({});
		expect(gauge.props).toMatchObject({ observerYaw: 0, observerPitch: -25 });
	});
});

describe("gauge element type unions", () => {
	test("gauge is a visual element type", () => {
		expect(VISUAL_ELEMENT_TYPES).toContain("gauge");
	});

	test("GraphicTrack accepts gauge elements", () => {
		const gauge: GaugeElement = {
			id: "g1",
			name: "Speed",
			type: "gauge",
			gaugeId: "gauge-speed",
			bindings: { value: "speed" },
			unitSystem: "metric",
			duration: mediaTimeFromSeconds({ seconds: 100 }),
			startTime: ZERO_MEDIA_TIME,
			trimStart: ZERO_MEDIA_TIME,
			trimEnd: ZERO_MEDIA_TIME,
			params: {},
		};
		const track: GraphicTrack = {
			id: "t1",
			type: "graphic",
			name: "Graphics",
			elements: [gauge],
			hidden: false,
		};
		const all: TimelineElement[] = track.elements;
		expect(all[0]?.type).toBe("gauge");
	});
});
