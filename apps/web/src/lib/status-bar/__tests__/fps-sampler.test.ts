import { describe, expect, it, beforeEach, spyOn } from "bun:test";
import { FpsSampler } from "../fps-sampler";

describe("FpsSampler", () => {
	let now = 0;

	beforeEach(() => {
		now = 1_000_000;
		spyOn(performance, "now").mockImplementation(() => now);
	});

	function advance(ms: number): void {
		now += ms;
	}

	it("reports 0 before the first full window", () => {
		const s = new FpsSampler();
		s.tick();
		s.tick();
		expect(s.getFps()).toBe(0);
	});

	it("does not count idle time before the first event", () => {
		const s = new FpsSampler();
		advance(10_000);
		s.tick();
		expect(s.getFps()).toBe(0);

		for (let i = 0; i < 10; i++) {
			advance(100);
			s.tick();
		}
		expect(s.getFps()).toBeCloseTo(10, 5);
	});

	it("computes fps once the window elapses", () => {
		const s = new FpsSampler();
		// 10 ticks over 999 ms → below threshold.
		for (let i = 0; i < 9; i++) {
			advance(100);
			s.tick();
		}
		// 900 ms elapsed, 9 ticks — still short.
		expect(s.getFps()).toBe(0);
		// Cross 1000 ms boundary on the 10th tick.
		advance(100);
		s.tick();
		expect(s.getFps()).toBeCloseTo(10, 5);
	});

	it("notifies subscribers exactly once per completed window", () => {
		const s = new FpsSampler();
		let calls = 0;
		s.subscribe(() => {
			calls++;
		});

		// 30 ticks over 900 ms — no completion.
		for (let i = 0; i < 30; i++) {
			advance(30);
			s.tick();
		}
		expect(calls).toBe(0);

		// Push past 1 s.
		advance(200);
		s.tick();
		expect(calls).toBe(1);

		// Next window: 20 ticks × 60 ms = 1200 ms.
		for (let i = 0; i < 20; i++) {
			advance(60);
			s.tick();
		}
		expect(calls).toBe(2);
	});

	it("resets the window after each notification", () => {
		const s = new FpsSampler();
		// First window: 20 ticks × 50 ms = 1000 ms → 20 fps.
		for (let i = 0; i < 20; i++) {
			advance(50);
			s.tick();
		}
		expect(s.getFps()).toBeCloseTo(20, 5);

		// Second window: 40 ticks × 25 ms = 1000 ms → 40 fps.
		for (let i = 0; i < 40; i++) {
			advance(25);
			s.tick();
		}
		expect(s.getFps()).toBeCloseTo(40, 5);
	});

	it("unsubscribe stops future notifications", () => {
		const s = new FpsSampler();
		let calls = 0;
		const off = s.subscribe(() => {
			calls++;
		});

		for (let i = 0; i < 10; i++) {
			advance(100);
			s.tick();
		}
		expect(calls).toBe(1);

		off();
		for (let i = 0; i < 10; i++) {
			advance(100);
			s.tick();
		}
		expect(calls).toBe(1);
	});

	it("reset() clears fps and window", () => {
		const s = new FpsSampler();
		for (let i = 0; i < 10; i++) {
			advance(100);
			s.tick();
		}
		expect(s.getFps()).toBeCloseTo(10, 5);
		s.reset();
		expect(s.getFps()).toBe(0);
	});

	it("accepts an externally sampled FPS value", () => {
		const s = new FpsSampler();
		let calls = 0;
		s.subscribe(() => calls++);
		s.report(23.5);
		expect(s.getFps()).toBe(23.5);
		expect(calls).toBe(1);
	});

	it("external reports reset partial local sampling windows", () => {
		const s = new FpsSampler();
		advance(900);
		s.tick();
		s.report(30);
		advance(200);
		s.tick();
		expect(s.getFps()).toBe(30);
	});
});
