import { expect, test } from "bun:test";
import {
	MeterChannel,
	MeterReadings,
	amplitudeToDb,
} from "./audio-meter-display";

test("retains measurements between reports, but clears stale data and measured silence", () => {
	const readings = new MeterReadings();
	const peaks = new Float32Array([0.5, 0.25]);
	readings.update(peaks, 1, 0, true);
	peaks.fill(0);
	for (let now = 16; now < 42; now += 16) {
		readings.update(peaks, 1, now, true);
		expect([...readings.levels]).toEqual([0.5, 0.25]);
	}
	readings.update(peaks, 2, 43, true);
	expect([...readings.levels]).toEqual([0, 0]);
	peaks.fill(1);
	readings.update(peaks, 3, 50, true);
	readings.update(peaks, 3, 301, true);
	expect([...readings.levels]).toEqual([0, 0]);
});

test("dBFS maps silence, unity and half amplitude", () => {
	expect(amplitudeToDb(0)).toBe(-60);
	expect(amplitudeToDb(1)).toBe(0);
	expect(amplitudeToDb(0.5)).toBeCloseTo(-6.0206, 3);
});

test("peak holds for one second then decays at 20 dB/s, without frame-rate dependence", () => {
	const meter = new MeterChannel();
	meter.update(1, 100);
	meter.update(0, 1100);
	expect(meter.peakDb).toBe(0);
	meter.update(0, 1600);
	expect(meter.peakDb).toBe(-10);
	meter.reset();
	expect(meter.peakDb).toBe(-60);
});
