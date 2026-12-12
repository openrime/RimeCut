import { describe, expect, it } from "bun:test";
import mapViewFeature from "../index";
import type { PropertyTabContext } from "@rimecut/api/react";
import type { GpsMetadata } from "../types";

// Exercise plugin admission directly; host tests combine these tabs with Sphere.

function ctx(overrides: {
	elementType?: string;
	gps?: GpsMetadata | undefined;
	mediaAssetKeys?: Record<string, unknown>;
}): PropertyTabContext {
	const { elementType = "video", gps, mediaAssetKeys = {} } = overrides;
	return {
		elementType,
		sourceTimeAtTimeline: (timelineTime) =>
			Math.max(0, Math.min(1_000, timelineTime)),
		element: {
			id: "el-1",
			params: {},
			startTime: 0,
			duration: 1_000,
			trimStart: 0,
		},
		mediaAsset:
			gps === undefined ? { ...mediaAssetKeys } : { ...mediaAssetKeys, gps },
	};
}

const gpsPresent: GpsMetadata = {
	hasGps: true,
	hasQuaternions: false,
	sampleCount: 100,
	sampleRate: 10,
	bbox: { minLat: 45, maxLat: 46, minLon: -75, maxLon: -74 },
	durationSec: 10,
	gpsDataRef: "el-1",
};

describe("map-view ui.propertyTabs handler — eligibility contract", () => {
	const handler = mapViewFeature
		.getHandlers()
		.find((candidate) => candidate.point === "ui.propertyTabs");
	if (!handler || handler.point !== "ui.propertyTabs") {
		throw new Error("ui.propertyTabs handler missing");
	}
	const render = (input: PropertyTabContext) => {
		const output = handler.handle(input);
		if (output instanceof Promise)
			throw new Error("UI handler must be synchronous");
		return output;
	};

	it("contributes no tabs for non-video media", () => {
		for (const elementType of ["audio", "text", "image"]) {
			expect(render(ctx({ elementType, gps: gpsPresent }))).toEqual([]);
		}
	});

	it("contributes no tabs without GPS", () => {
		expect(render(ctx({ gps: undefined }))).toEqual([]);
		expect(render(ctx({ mediaAssetKeys: { gps: { hasGps: false } } }))).toEqual(
			[],
		);
	});

	it("contributes Map content for a GPS video", () => {
		const tabs = render(ctx({ gps: gpsPresent }));
		expect(tabs).toHaveLength(1);
		expect(tabs[0].id).toBe("map");
		expect(tabs[0].label).toBe("plugin.map-view.tab.label");
		expect(tabs[0].content({ trackId: "track" })).not.toBeNull();
	});

	it("does not register Map in the legacy extension slot", () => {
		expect(
			mapViewFeature
				.getHandlers()
				.some((item) => item.point === "ui.mediaTabExtensions"),
		).toBe(false);
	});
});
