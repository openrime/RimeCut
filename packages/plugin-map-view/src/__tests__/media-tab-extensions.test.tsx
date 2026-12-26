import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PluginHostContext, type PluginHost } from "@rimecut/api";
import type { PropertyTabContext } from "@rimecut/api/react";
import mapViewFeature from "../index";
import zhCN from "../i18n/zh-CN.json";
import { BasemapPicker } from "../media-tab-section/basemap-picker";
import { DopPicker } from "../media-tab-section/dop-picker";
import { HeadingToggle } from "../media-tab-section/heading-toggle";
import { MediaTabSection } from "../media-tab-section";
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

const stationaryGps: GpsMetadata = {
	...gpsPresent,
	hasQuaternions: true,
	bbox: { minLat: 45, maxLat: 45, minLon: -75, maxLon: -75 },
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

	it("renders toolbar controls standalone without PluginHostProvider using English fallback", () => {
		const html = renderToStaticMarkup(
			createElement(
				"div",
				null,
				createElement(HeadingToggle),
				createElement(DopPicker),
				createElement(BasemapPicker),
			),
		);
		expect(html).toContain("Heading");
		expect(html).toContain("DOP auto");
		expect(html).toContain("DOP off");
		expect(html).toContain('aria-label="Basemap"');
		expect(html).toContain("OpenFreeMap Liberty");
	});

	it("localizes toolbar controls and stationary hint through PluginHostContext", () => {
		const messages = zhCN as Record<string, string>;
		const host = {
			t: (key: string) => {
				const prefix = "plugin.map-view.";
				return key.startsWith(prefix)
					? (messages[key.slice(prefix.length)] ?? key)
					: key;
			},
			locale: "zh-CN",
		} as unknown as PluginHost;
		const html = renderToStaticMarkup(
			createElement(
				PluginHostContext.Provider,
				{ value: host },
				createElement(MediaTabSection, { ctx: ctx({ gps: stationaryGps }) }),
			),
		);
		expect(html).toContain("静止");
		expect(html).toContain("朝向");
		expect(html).toContain("DOP 自动");
		expect(html).toContain("DOP 关闭");
		expect(html).toContain('aria-label="底图"');
		expect(html).toContain("OpenFreeMap Liberty");
	});
});
