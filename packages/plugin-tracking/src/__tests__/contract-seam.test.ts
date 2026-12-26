import { describe, expect, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	PluginHostContext,
	validatePluginManifest,
	type PluginHost,
	type PluginUI,
	type PropertyTabContext,
} from "@rimecut/api";
import manifest from "../../package.json";
import { trackingElementParams } from "../params";
import { buildTrackingTab } from "../tracking-tab";
import zhCN from "../i18n/zh-CN.json";
import type {
	TrackerProvider,
	TrackingDetectorProvider,
	TrackingFrameInput,
} from "@rimecut/tracking-contract";

describe("tracking plugin manifest", () => {
	test("requires only the public track capability for marker tracking", () => {
		const declared = manifest["rimecut-plugin"];
		expect(declared.requiresCapabilities).toEqual([
			"compute.tracking.track/v1",
		]);
		expect(declared.apiVersion).toBe("^0.5.0");
		expect(declared.provides).toBeUndefined();
	});
	test("does not package the premium custom tracker", () => {
		expect(manifest["rimecut-rust"].packages).not.toContain(
			"rimeflow-custom-track",
		);
	});
	test("does not statically expose the premium custom tracker in the model menu", () => {
		const modelParam = trackingElementParams.find(
			(param) => param.key === "tracking.model",
		);
		expect(modelParam?.options).not.toContainEqual(
			expect.objectContaining({ value: "custom-track" }),
		);
	});
	test("passes @rimecut/api schema validation", () => {
		expect(validatePluginManifest(manifest["rimecut-plugin"])).toEqual({
			valid: true,
			errors: [],
		});
	});

	test("derives region mode from registered capability menu options and localizes marker action labels", () => {
		const passthrough =
			(tag: string) =>
			({ children }: { children?: ReactNode }) =>
				createElement(tag, null, children);
		const ui = {
			Section: passthrough("section"),
			SectionHeader: passthrough("div"),
			SectionTitle: passthrough("h3"),
			SectionContent: passthrough("div"),
			SectionFields: passthrough("div"),
			SectionField: passthrough("div"),
			NumberField: () => createElement("input"),
			Slider: () => createElement("div"),
			Select: passthrough("div"),
			SelectTrigger: passthrough("div"),
			SelectValue: () => createElement("span"),
			SelectContent: passthrough("div"),
			SelectItem: passthrough("div"),
		} as unknown as PluginUI;
		const messages = zhCN as Record<string, string>;
		const host = {
			editor: { timeline: { updateElements: () => {} }, tracking: {} },
			ui,
			capabilities: { getAll: () => [] },
			t: (key: string) => {
				const prefix = "plugin.tracking.";
				return key.startsWith(prefix)
					? (messages[key.slice(prefix.length)] ?? key)
					: key;
			},
			locale: "zh-CN",
		} as unknown as PluginHost;
		const tab = buildTrackingTab({
			elementType: "video",
			sourceTimeAtTimeline: (time) => time,
			element: {
				id: "el-1",
				startTime: 0,
				duration: 1_000,
				trimStart: 0,
				params: {
					"tracking.model": "yolov8n-track",
					"tracking.markersList": JSON.stringify([
						{
							id: "Marker 1",
							position: { x: 0.25, y: 0.5 },
							searchRadius: 10,
							patternRadius: 5,
							referenceFrame: 0,
							color: "#ff0000",
							locked: false,
						},
						{
							id: "Marker 2",
							position: { x: 0.75, y: 0.5 },
							searchRadius: 10,
							patternRadius: 5,
							referenceFrame: 0,
							color: "#00ff00",
							locked: true,
						},
					]),
				},
			},
		} as PropertyTabContext);
		const html = renderToStaticMarkup(
			createElement(
				PluginHostContext.Provider,
				{ value: host },
				tab.content({ trackId: "track-1" }),
			),
		);
		// Without a registered region provider, yolov8n-track must not trigger region mode via hardcoded ID.
		expect(html).toContain("标记点");
		expect(html).toContain('aria-label="锁定"');
		expect(html).toContain('aria-label="解锁"');
		expect(html).toContain('aria-label="删除"');
	});
});

// bun:test runs in a Node-like env without OffscreenCanvas; the contract only
// requires a CanvasImageSource-typed value, not a functioning canvas.
const fakeFrameSource = {} as unknown as CanvasImageSource;

describe("tracking contract shape", () => {
	test("TrackingFrameInput carries frame, time, canvas dims, and optional panoramic flag", () => {
		const canvas = fakeFrameSource;
		const input: TrackingFrameInput = {
			source: canvas,
			frame: 12,
			time: 0.5,
			generation: 1,
			coordinateSpace: "stabilized-erp",
			canvasWidth: 4,
			canvasHeight: 4,
			panoramic: true,
		};
		expect(input.panoramic).toBe(true);
		expect(input.canvasWidth * input.canvasHeight).toBe(16);
	});

	test("stub detector implements the required surface", async () => {
		const detector: TrackingDetectorProvider = {
			supportedModels: ["yolov8n"],
			async init() {},
			async detect(request) {
				return {
					frame: request.frame,
					time: request.time,
					detections: [],
				};
			},
			dispose() {},
		};
		await detector.init({
			model: "yolov8n",
			assetService: { read: async () => new ArrayBuffer(0) },
		});
		const result = await detector.detect({
			source: fakeFrameSource,
			frame: 0,
			time: 0,
			generation: 1,
			coordinateSpace: "preview",
			canvasWidth: 1,
			canvasHeight: 1,
		});
		expect(result.detections).toEqual([]);
	});

	test("stub tracker implements the required surface", async () => {
		const tracker: TrackerProvider = {
			supportedAlgorithms: ["lk"],
			async init() {},
			async addTarget() {},
			removeTarget() {},
			async step() {
				return [];
			},
			dispose() {},
		};
		await tracker.init({ algorithm: "lk", canvasWidth: 4, canvasHeight: 4 });
		await tracker.addTarget({ targetId: "m1", point: { x: 0.5, y: 0.5 } });
		const updates = await tracker.step({
			source: fakeFrameSource,
			frame: 1,
			time: 0.033,
			generation: 1,
			coordinateSpace: "preview",
			canvasWidth: 4,
			canvasHeight: 4,
		});
		expect(updates).toEqual([]);
		tracker.removeTarget("m1");
		tracker.dispose();
	});
});
