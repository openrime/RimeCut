import { describe, expect, test } from "bun:test";
import type { ProjectDocument } from "@rimecut/api/headless";
import { evaluateTestWorkerFrame as evaluateWorkerFrame } from "@/test-utils/scene-frame";

function gaugeDocument(): ProjectDocument {
	return {
		projectId: "gauge-golden",
		schemaVersion: 2,
		revision: { counter: 1, hash: "0".repeat(64) },
		metadata: {
			title: "gauge-golden",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "test", appVersion: "0" },
		},
		timeline: {
			durationMicroseconds: 10_000_000,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48000,
			channels: 2,
		},
		renderSettings: {
			width: 1920,
			height: 1080,
			background: { type: "color", color: "transparent" },
		} as ProjectDocument["renderSettings"],
		providers: {},
		scenes: [
			{
				sceneId: "scene-1",
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: "0".repeat(64),
				payload: {
					canvasSize: { width: 1920, height: 1080 },
					background: { type: "color", color: "#000000" },
					tracks: {
						overlay: [
							{
								id: "graphic-1",
								type: "graphic",
								name: "Overlay",
								hidden: false,
								elements: [
									{
										id: "gauge-1",
										name: "Speed",
										type: "gauge",
										gaugeId: "gauge-speed",
										bindings: { value: "view-pan" },
										unitSystem: "metric",
										duration: 5 * 120_000,
										startTime: 0,
										trimStart: 0,
										trimEnd: 0,
										params: {},
									},
								],
							},
						],
						main: {
							id: "main-1",
							type: "video",
							name: "Main",
							hidden: false,
							elements: [],
						},
						audio: [],
					},
				} as never,
			},
		],
		currentSceneId: "scene-1",
	};
}

describe("gauge Worker resource capability", () => {
	test("reports unavailable gauge rasterization instead of silently hiding authored content", async () => {
		await expect(
			evaluateWorkerFrame(
				gaugeDocument(),
				{
					sessionId: "gauge-golden",
					sceneId: "scene-1",
					timeMicroseconds: 1_000_000,
					width: 1920,
					height: 1080,
				} as never,
				[],
			),
		).rejects.toThrow(/Gauge (resource|definition)/);
	});
});
