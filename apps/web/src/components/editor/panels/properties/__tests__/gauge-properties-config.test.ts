import { describe, expect, test } from "bun:test";
import { mediaTimeFromSeconds } from "@/lib/wasm";
import { getPropertiesConfig } from "../registry";
import type { MediaAsset } from "@/lib/media/types";
import type { GaugeElement } from "@/lib/timeline/types";

function gaugeElement(): GaugeElement {
	return {
		id: "g1",
		name: "Speed",
		type: "gauge",
		gaugeId: "gauge-speed",
		bindings: { value: "speed" },
		unitSystem: "metric",
		duration: mediaTimeFromSeconds({ seconds: 5 }),
		startTime: mediaTimeFromSeconds({ seconds: 0 }),
		trimStart: mediaTimeFromSeconds({ seconds: 0 }),
		trimEnd: mediaTimeFromSeconds({ seconds: 0 }),
		params: {},
	};
}

describe("gauge properties config", () => {
	test("Data tab is last and default tab is transform", () => {
		const config = getPropertiesConfig({
			element: gaugeElement(),
			mediaAssets: [] as MediaAsset[],
		});
		expect(config).not.toBeNull();
		const ids = config?.tabs.map((tab) => tab.id) ?? [];
		expect(config?.defaultTab).toBe("transform");
		expect(ids[ids.length - 1]).toBe("data");
		expect(ids.indexOf("data")).toBe(ids.length - 1);
	});

	test("Data tab label is the full i18n key per panel convention", async () => {
		const config = getPropertiesConfig({
			element: gaugeElement(),
			mediaAssets: [] as MediaAsset[],
		});
		const dataTab = config?.tabs.find((tab) => tab.id === "data");
		expect(dataTab?.label).toBe("editor.panels.properties.tab.data");
	});
	test("motion attitude exposes its dedicated data tab label", () => {
		const config = getPropertiesConfig({
			element: { ...gaugeElement(), gaugeId: "motion-attitude" },
			mediaAssets: [] as MediaAsset[],
		});
		const dataTab = config?.tabs.find((tab) => tab.id === "data");
		expect(dataTab?.label).toBe("editor.panels.properties.tab.motion");
	});
	test("relative stabilization gauge exposes the motion data tab", () => {
		const config = getPropertiesConfig({
			element: { ...gaugeElement(), gaugeId: "motion-relative" },
			mediaAssets: [] as MediaAsset[],
		});
		expect(config?.tabs.find((tab) => tab.id === "data")?.label).toBe(
			"editor.panels.properties.tab.motion",
		);
	});
});
