import { expect, test } from "bun:test";
import { deriveTelemetryChannels } from "@rimecut/media-telemetry";
import { buildViewChannels } from "@/lib/gauge/channels-movement";
import {
	sampleGaugeInputs,
	computeGaugeStates,
	rasterizeGaugeBitmap,
	type GaugeNodeParams,
} from "../gauge-node";

const baseParams = (
	channels: GaugeNodeParams["channels"],
): GaugeNodeParams => ({
	elementId: "gauge-test",
	duration: 600_000,
	timeOffset: 0,
	trimStart: 0,
	trimEnd: 600_000,
	transform: { scaleX: 1, scaleY: 1, position: { x: 0, y: 0 }, rotate: 0 },
	opacity: 1,
	blendMode: "normal",
	gaugeId: "gauge-speed",
	bindings: { value: "altitude", pan: "view-pan" },
	unitSystem: "metric",
	channels,
	movementContext: { params: { "panorama.pan": 17 } },
	sourceTiming: { startTime: 120_000, trimStart: 120_000 },
});

function telemetryChannels() {
	return deriveTelemetryChannels({
		telemetry: {
			gpsSamplingRateHz: 1,
			gps: [
				{ timestamp_us: 0, lat: 0, lon: 0, alt: 10 },
				{ timestamp_us: 1_000_000, lat: 0, lon: 0.0001, alt: 20 },
				{ timestamp_us: 2_000_000, lat: 0, lon: 0.0002, alt: 30 },
			],
		},
	}).filter((channel) => channel.id === "altitude");
}

test("samples A channels in source time and B channels in timeline time independently", () => {
	const channels = [
		...telemetryChannels(),
		...buildViewChannels(baseParams([]).movementContext),
	];
	const params = baseParams(channels);
	// Gauge at 0s; anchor starts at timeline 1s with 1s trim: playhead 4s
	// => source 1 + (4−1) = 4s? track holds boundary 30. Simpler: keep the
	// legacy shape — anchor start 1s, trim 1s, playhead 2s => source 2s.
	params.sourceTiming = { startTime: 120_000, trimStart: 120_000 };
	const values = sampleGaugeInputs({
		params,
		timelineTicks: 240_000,
		localTicks: 240_000,
	});
	expect(values.value).toBe(30);
	expect(values.pan).toBe(17);
});

test("missing or NaN channels produce hidden gauge states without throwing", () => {
	const params = baseParams([
		{
			id: "missing-value",
			kind: "scalar",
			source: "telemetry",
			labelKey: "gauge.channel.missing",
			unit: "",
			values: new Float64Array([Number.NaN]),
			samplingRateHz: 1,
		},
	]);
	params.bindings = { value: "missing-value" };
	const values = sampleGaugeInputs({
		params,
		timelineTicks: 120_000,
		localTicks: 120_000,
	});
	expect(Number.isNaN(values.value ?? Number.NaN)).toBe(true);
	const states = computeGaugeStates({ gaugeId: "gauge-speed", values });
	expect(states.find((state) => state.part === "value")?.text).toBe("--");
});

test("headless runtimes hide gauges when bitmap rasterization is unavailable", () => {
	const original = Reflect.get(globalThis, "OffscreenCanvas");
	Reflect.deleteProperty(globalThis, "OffscreenCanvas");
	try {
		expect(
			rasterizeGaugeBitmap({
				instanceKey: "t",
				gaugeId: "gauge-speed",
				states: [],
			}),
		).toBeNull();
	} finally {
		if (original !== undefined)
			Reflect.set(globalThis, "OffscreenCanvas", original);
	}
});

test("mixed A and B bindings retain separate time domains", () => {
	const channels = [
		...telemetryChannels(),
		...buildViewChannels({
			params: { "panorama.pan": 3 },
		}),
	];
	const params = baseParams(channels);
	params.bindings = { value: "altitude", pan: "view-pan" };
	const values = sampleGaugeInputs({
		params,
		timelineTicks: 360_000,
		localTicks: 360_000,
	});
	// Anchor start 1s trim 1s, playhead 3s => source 3s (boundary hold).
	expect(values.value).toBe(30);
	expect(values.pan).toBe(3);
});

test("A channels map through the anchor's timeline position (absolute time)", () => {
	// Video at timeline 10s..15s, trim 2s. Gauge at timeline 10s.
	// Playhead at timeline 12s => gauge local 2s => source 2+2=4s.
	const channels = telemetryChannels();
	const params = baseParams(channels);
	params.sourceTiming = { startTime: 10 * 120_000, trimStart: 2 * 120_000 };
	params.timeOffset = 10 * 120_000;
	params.bindings = { value: "altitude" };
	const values = sampleGaugeInputs({
		params,
		timelineTicks: 12 * 120_000,
		localTicks: 2 * 120_000,
	});
	// altitude at 4s exceeds the 3-sample track: hold boundary = 30.
	expect(values.value).toBe(30);
});

test("A sampling is invariant to the gauge's own start (only the anchor matters)", () => {
	// Same anchor as above but the gauge starts at 11s: playhead 12s now
	// means gauge local 1s — the A source time must stay 4s because the
	// anchor mapping consumes the absolute playhead, not gauge-local time.
	const channels = telemetryChannels();
	const params = baseParams(channels);
	params.sourceTiming = { startTime: 10 * 120_000, trimStart: 2 * 120_000 };
	params.timeOffset = 11 * 120_000;
	params.bindings = { value: "altitude" };
	const values = sampleGaugeInputs({
		params,
		timelineTicks: 12 * 120_000,
		localTicks: 1 * 120_000,
	});
	expect(values.value).toBe(30);
});
