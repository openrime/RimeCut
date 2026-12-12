import { expect, test } from "bun:test";
import type { GaugeChannel } from "@rimecut/media-telemetry";
import { sampleGaugeInputs, type GaugeNodeParams } from "../gauge-node";

/**
 * Preview-path reproduction: the canvas renderer's synchronous prepare()
 * calls resolveRenderTree (not the async variant). If A channels were
 * never attached (the async-only attach bug), the speed slot resolves to
 * undefined/NaN and the text driver must show "--" — never a stale 0.
 * This test pins the no-channel sampling semantics.
 */

function paramsWithoutAChannels(): GaugeNodeParams {
	const viewOnly: GaugeChannel[] = [
		{
			id: "view-pan",
			kind: "scalar",
			source: "movement",
			labelKey: "gauge.channel.view-pan",
			unit: "deg",
			evaluate: () => 42,
		},
	];
	return {
		elementId: "g",
		duration: 600_000,
		timeOffset: 0,
		trimStart: 0,
		trimEnd: 600_000,
		transform: { scaleX: 1, scaleY: 1, position: { x: 0, y: 0 }, rotate: 0 },
		opacity: 1,
		blendMode: "normal",
		gaugeId: "gauge-speed",
		bindings: { value: "speed" },
		unitSystem: "metric",
		channels: viewOnly,
		movementContext: { params: {} },
		sourceTiming: { startTime: 0, trimStart: 0 },
		sourceMediaId: "asset-x",
	};
}

test("missing A channel yields NaN (placeholder), not 0", () => {
	const values = sampleGaugeInputs({
		params: paramsWithoutAChannels(),
		timelineTicks: 240_000,
		localTicks: 240_000,
	});
	expect(Number.isNaN(values.value ?? Number.NaN)).toBe(true);
});

test("speed channel present yields its sampled value at the mapped source time", () => {
	const speed: GaugeChannel = {
		id: "speed",
		kind: "scalar",
		source: "telemetry",
		labelKey: "gauge.channel.speed",
		unit: "m/s",
		samplingRateHz: 1,
		values: Float64Array.from([8, 12, 16, 20]),
	};
	const params = paramsWithoutAChannels();
	params.channels = [speed, ...params.channels];
	const values = sampleGaugeInputs({
		params,
		timelineTicks: 360_000, // anchor at 0, trim 0 → source 3s → 20
		localTicks: 360_000,
	});
	expect(values.value).toBe(20);
});
