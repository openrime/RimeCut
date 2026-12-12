import { describe, expect, it } from "bun:test";
import mapViewFeature from "../index";
import type { PropertyTabContext } from "@rimecut/api/react";
import type { GpsMetadata } from "../types";

// The inspector contribution is absent for media without GPS and present
// for GPS video assets, including metadata persisted before gpsDataRef.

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

describe("map-view media inspector visibility", () => {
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

	it("contributes no map tab for non-video media", () => {
		expect(render(ctx({ elementType: "audio", gps: gpsPresent }))).toEqual([]);
		expect(render(ctx({ elementType: "text", gps: gpsPresent }))).toEqual([]);
		expect(render(ctx({ elementType: "image", gps: gpsPresent }))).toEqual([]);
	});

	it("contributes no map tab without GPS metadata", () => {
		expect(render(ctx({ gps: undefined }))).toEqual([]);
	});

	it("contributes no map tab when persisted GPS metadata is disabled", () => {
		// TypeScript pins hasGps to `true`, but runtime data from IndexedDB
		// migrations could carry stale shapes — assert we still bail.
		const stale = { hasGps: false } as unknown as GpsMetadata;
		expect(render(ctx({ gps: stale }))).toEqual([]);
	});

	it("contributes the map inspector for GPS video", () => {
		const tabs = render(ctx({ gps: gpsPresent }));
		expect(tabs.map(({ id, label }) => ({ id, label }))).toEqual([
			{ id: "map", label: "plugin.map-view.tab.label" },
		]);
		expect(typeof tabs[0]?.content).toBe("function");
	});

	it("keeps the section usable when gpsDataRef is absent from stale metadata", () => {
		// Assets persisted before gpsDataRef existed (or with corrupted
		// metadata) must still mount the map; the section falls back to
		// the asset id instead of calling loadGpsTrack(undefined).
		const stale = { ...gpsPresent, gpsDataRef: undefined } as GpsMetadata;
		const node = render(
			ctx({
				gps: stale,
				mediaAssetKeys: { id: "asset-42" },
			}),
		);
		expect(node.map((tab) => tab.id)).toEqual(["map"]);
	});
});
