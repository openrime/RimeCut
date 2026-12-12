import { describe, expect, test } from "bun:test";
import {
	buildGaugeDragPayload,
	getGaugeCatalogItems,
	resolveGaugeSource,
} from "../gauges";
describe("gauges panel helpers", () => {
	test("lists motion attitude and no longer offers panorama globe creation", () => {
		const ids = getGaugeCatalogItems().map(({ id }) => id);
		expect(ids).toContain("motion-attitude");
		expect(ids).toContain("motion-relative");
		expect(ids).not.toContain("panorama-globe");
	});

	test("constructs gauge drag payload", () => {
		expect(
			buildGaugeDragPayload({
				gaugeId: "gauge-speed",
				name: "Speed",
				labelKey: "gauge.widget.speed",
			}),
		).toEqual({
			id: "gauge-speed",
			type: "gauge",
			gaugeId: "gauge-speed",
			name: "Speed",
			labelKey: "gauge.widget.speed",
		});
	});

	test("resolves one selected video source without requiring GPS metadata", () => {
		const selected = [{ id: "v1", type: "video", mediaId: "m1" }];
		expect(resolveGaugeSource({ selectedElements: selected })).toEqual({
			sourceElementId: "v1",
			mediaId: "m1",
		});
		expect(
			resolveGaugeSource({
				selectedElements: [{ id: "v1", type: "image", mediaId: "m1" }],
			}),
		).toEqual({});
		expect(
			resolveGaugeSource({
				selectedElements: [
					...selected,
					{ id: "v2", type: "video", mediaId: "m2" },
				],
			}),
		).toEqual({});
	});

	test("motion gauge drag payload carries its explicitly selected source", () => {
		expect(
			buildGaugeDragPayload({
				gaugeId: "motion-attitude",
				name: "Motion attitude",
				labelKey: "gauge.widget.motion-attitude",
				sourceElementId: "v1",
				mediaId: "m1",
			}),
		).toMatchObject({
			gaugeId: "motion-attitude",
			sourceElementId: "v1",
			mediaId: "m1",
		});
	});
});
