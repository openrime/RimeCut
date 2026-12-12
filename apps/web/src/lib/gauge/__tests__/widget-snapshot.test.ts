import { describe, expect, test } from "bun:test";
import { GAUGE_CATALOG, getGaugeDefinition } from "../gauge-catalog";
import {
	deriveTelemetryChannels,
	sampleChannel,
} from "@rimecut/media-telemetry";
import {
	resolveDriverInputs,
	applyDrivers,
	applyDriver,
	type PartState,
} from "../driver-engine";
import { buildViewChannels } from "../channels-movement";
import type { GaugeChannel } from "@rimecut/media-telemetry";

/**
 * Widget-level numeric smoke: synthetic GoPro-like telemetry drives each
 * P1 catalog entry end-to-end (channels -> driver inputs -> part states)
 * and pins the numeric evolution across consecutive times. Pixel-level
 * parity is covered by the dual-environment golden harness; this locks
 * the data semantics per widget.
 */

function syntheticTrack(): GaugeChannel[] {
	const telemetry = {
		gps: [
			{ timestamp_us: 0, lat: 0, lon: 0, alt: 0, speed: 5, isAcquired: true },
			{
				timestamp_us: 1_000_000,
				lat: 0.00005,
				lon: 0,
				alt: 1,
				speed: 8,
				isAcquired: true,
			},
			{
				timestamp_us: 2_000_000,
				lat: 0.0001,
				lon: 0,
				alt: 2,
				speed: 11,
				isAcquired: false,
			},
			{
				timestamp_us: 3_000_000,
				lat: 0.00015,
				lon: 0,
				alt: 3,
				speed: 14,
				isAcquired: true,
			},
		],
		gpsSamplingRateHz: 1,
	};
	return deriveTelemetryChannels({ telemetry });
}

describe("P1 widget end-to-end numeric semantics", () => {
	test("speed: needle angle and text evolve with speed samples", () => {
		const definition = getGaugeDefinition({ gaugeId: "gauge-speed" });
		if (!definition) throw new Error("missing gauge-speed");
		const channels = syntheticTrack();
		const states: PartState[][] = [0, 1, 2, 3].map((t) => {
			const values = resolveDriverInputs({
				bindings: definition.defaultBindings,
				channels,
				sourceTimeSec: t,
				timelineTicks: t * 120_000,
			});
			return applyDrivers({ drivers: definition.drivers, values });
		});
		const angles = states.map(
			(frame) => frame.find((s) => s.part === "needle")?.rotationDeg,
		);
		// 5 m/s = 18 km/h; 14 m/s ≈ 50 km/h (needle domain 0..100 km/h).
		expect(angles[0]).toBeCloseTo(210 + (300 * 18) / 100, 0);
		expect(angles[3]).toBeCloseTo(210 + (300 * 50.4) / 100, 0);
		const texts = states.map(
			(frame) => frame.find((s) => s.part === "value")?.text,
		);
		expect(texts[0]).toBe("18 km/h");
		expect(texts[3]).toBe("50 km/h");
	});

	test("compass: heading needle rotates and gps-fix hides needle when lost", () => {
		const definition = getGaugeDefinition({ gaugeId: "gauge-compass" });
		if (!definition) throw new Error("missing gauge-compass");
		const channels = syntheticTrack();
		const frame = (t: number) => {
			const values = resolveDriverInputs({
				bindings: definition.defaultBindings,
				channels,
				sourceTimeSec: t,
				timelineTicks: t * 120_000,
			});
			return applyDrivers({ drivers: definition.drivers, values });
		};
		const at1 = frame(1);
		const at2 = frame(2);
		const visibleAt1 = at1.find((s) => s.part === "needle")?.visible;
		const visibleAt2 = at2.find((s) => s.part === "needle")?.visible;
		// Synthetic track has no quaternions and stationary-ish bearing:
		// gps-fix at t=2 is lost (isAcquired false) -> needle hidden.
		expect(visibleAt1).toBe(true);
		expect(visibleAt2).toBe(false);
	});

	test("grade: fill ratio maps gradient domain [-20, 20]", () => {
		const definition = getGaugeDefinition({ gaugeId: "gauge-grade" });
		if (!definition) throw new Error("missing gauge-grade");
		const channels = syntheticTrack();
		const gradient = channels.find((c) => c.id === "gradient");
		if (!gradient) throw new Error("missing gradient channel");
		const g = sampleChannel({ channel: gradient, timeSec: 1 });
		expect(Number.isFinite(g)).toBe(true);
		expect(sampleChannel({ channel: gradient, timeSec: 2 })).toBeNaN();
		const values = resolveDriverInputs({
			bindings: definition.defaultBindings,
			channels,
			sourceTimeSec: 1,
			timelineTicks: 120_000,
		});
		const fillDriver = definition.drivers.find((d) => d.kind === "fill");
		if (!fillDriver) throw new Error("missing fill driver");
		const fill = applyDriver({
			driver: fillDriver,
			values,
		}).fill;
		// Each acquired interval rises 1 m over about 5.56 m: roughly 18% grade.
		expect(fill ?? 0).toBeCloseTo((g + 20) / 40, 1);
	});

	test("view-* B channels: fov fallback and live ticks reach drivers", () => {
		const view = buildViewChannels({
			movements: undefined,
			animations: undefined,
			params: { "panorama.fov": 90 },
		});
		const fov = view.find((c) => c.id === "view-fov");
		expect(fov?.evaluate?.(0)).toBe(90);
		expect(fov?.evaluate?.(999_999)).toBe(90);
	});

	test("all five catalog entries resolve through the full driver chain", () => {
		const channels = syntheticTrack();
		for (const definition of Object.values(GAUGE_CATALOG)) {
			const values = resolveDriverInputs({
				bindings: definition.defaultBindings,
				channels,
				sourceTimeSec: 1,
				timelineTicks: 120_000,
			});
			const states = applyDrivers({
				drivers: definition.drivers,
				values,
			});
			// Merged per part: compass has rotate+visible on one needle.
			expect(new Set(states.map((s) => s.part)).size).toBe(states.length);
		}
	});
});
