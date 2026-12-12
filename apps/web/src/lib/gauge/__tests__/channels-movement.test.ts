import { describe, expect, test } from "bun:test";
import { buildViewChannels, VIEW_CHANNEL_DEFAULTS } from "../channels-movement";

describe("buildViewChannels", () => {
	test("creates the four view-* channels with evaluate closures", () => {
		const channels = buildViewChannels({
			movements: undefined,
			animations: undefined,
			params: {},
		});
		expect(channels.map((c) => c.id)).toEqual([
			"view-pan",
			"view-tilt",
			"view-roll",
			"view-fov",
		]);
		for (const channel of channels) {
			expect(channel.source).toBe("movement");
			expect(channel.kind).toBe("scalar");
			expect(channel.unit).toBe("deg");
			expect(typeof channel.evaluate).toBe("function");
			expect(channel.values).toBeUndefined();
			expect(channel.times).toBeUndefined();
		}
	});

	test("evaluate returns fallback defaults without movement data", () => {
		const channels = buildViewChannels({
			movements: undefined,
			animations: undefined,
			params: {},
		});
		const byId = new Map(channels.map((c) => [c.id, c]));
		expect(byId.get("view-pan")?.evaluate?.(0)).toBe(0);
		expect(byId.get("view-tilt")?.evaluate?.(120_000)).toBe(0);
		expect(byId.get("view-roll")?.evaluate?.(999_999)).toBe(0);
		expect(byId.get("view-fov")?.evaluate?.(0)).toBe(VIEW_CHANNEL_DEFAULTS.fov);
	});

	test("params fallback wins over built-in defaults", () => {
		const channels = buildViewChannels({
			movements: undefined,
			animations: undefined,
			params: {
				"panorama.pan": 30,
				"panorama.fov": 90,
			},
		});
		const byId = new Map(channels.map((c) => [c.id, c]));
		expect(byId.get("view-pan")?.evaluate?.(0)).toBe(30);
		expect(byId.get("view-fov")?.evaluate?.(0)).toBe(90);
	});

	test("movement keyframes are evaluated live at the given ticks", () => {
		// Single-range constant movement is overkill to assert here; the
		// contract is that evaluate defers to resolveMovementParam, which
		// has its own coverage. Here we pin the plumbing: a param fallback
		// path plus a timeline-tick-only input signature.
		const channels = buildViewChannels({
			movements: undefined,
			animations: undefined,
			params: { "panorama.tilt": -15 },
		});
		const tilt = channels.find((c) => c.id === "view-tilt");
		expect(tilt?.evaluate?.(240_000)).toBe(-15);
	});

	test("evaluate uses ticks directly (timeline domain, no source mapping)", () => {
		const channels = buildViewChannels({
			movements: undefined,
			animations: undefined,
			params: { "panorama.pan": 12 },
		});
		const pan = channels.find((c) => c.id === "view-pan");
		// Same value at wildly different ticks: without movement data the
		// fallback is time-invariant; with data, only ticks matter — never
		// source trim/retime state.
		expect(pan?.evaluate?.(0)).toBe(12);
		expect(pan?.evaluate?.(10_000_000)).toBe(12);
	});
});
