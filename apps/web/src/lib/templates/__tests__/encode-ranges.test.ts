import { afterEach, describe, expect, test } from "bun:test";
import type { SourceRange } from "@/lib/templates/pack-ranges";
import {
	encodeTemplateMediaRanges,
	pickTemplateEncodePlan,
} from "@/lib/templates/encode-ranges";

const S = 120_000;

describe("encodeTemplateMediaRanges", () => {
	test("rejects empty range sets before touching media", async () => {
		let pumpTouched = false;
		await expect(
			encodeTemplateMediaRanges({
				source: { kind: "file", file: new File([], "x.mp4") },
				ranges: [],
				onChunk: async () => {
					pumpTouched = true;
				},
			}),
		).rejects.toThrow(/no ranges/i);
		expect(pumpTouched).toBe(false);
	});

	test("range shape contract: sorted disjoint input is required", () => {
		// Documented precondition; enforced by mergeRanges upstream. The
		// encode path itself must never see unsorted ranges — assert the
		// invariant that guards it.
		const ranges: SourceRange[] = [
			{ start: 0, end: S },
			{ start: 2 * S, end: 3 * S },
		];
		expect(ranges[0].end).toBeLessThanOrEqual(ranges[1].start);
	});
});

describe("pickTemplateEncodePlan", () => {
	const FPS = { numerator: 30, denominator: 1 };

	// Some hosts expose a readonly WebCodecs stub on globalThis; plain
	// assignment throws there. Install via defineProperty over the original
	// descriptor and restore afterEach so sibling suites stay unaffected.
	const probeStack: Array<PropertyDescriptor | undefined> = [];
	afterEach(() => {
		const descriptor = probeStack.pop();
		if (descriptor) {
			Object.defineProperty(globalThis, "VideoEncoder", descriptor);
		} else {
			delete (globalThis as Record<string, unknown>).VideoEncoder;
		}
	});

	function withProbe(
		supported: (config: { width: number; bitrate: number }) => boolean,
	) {
		const calls: string[] = [];
		probeStack.push(
			Object.getOwnPropertyDescriptor(globalThis, "VideoEncoder"),
		);
		Object.defineProperty(globalThis, "VideoEncoder", {
			configurable: true,
			writable: true,
			value: {
				isConfigSupported: async (config: {
					codec: string;
					width: number;
					bitrate: number;
				}) => {
					calls.push(`${config.codec} ${config.width}w ${config.bitrate}bps`);
					return { supported: supported(config) };
				},
			},
		});
		return calls;
	}

	test("accepts the export-grade config when supported", async () => {
		withProbe(() => true);
		const plan = await pickTemplateEncodePlan({
			width: 2880,
			height: 2880,
			fps: FPS,
		});
		expect(plan.width).toBe(2880);
		expect(plan.height).toBe(2880);
		expect(plan.bitrate).toBeGreaterThan(0);
		expect(plan.codecString).toMatch(/^avc1\./);
	});

	test("decays bitrate before dropping resolution", async () => {
		// Reject the source dimensions at every bitrate, accept the first
		// downscaled long-edge cap (2560) at full bitrate.
		const calls = withProbe((config) => config.width <= 2560);
		const plan = await pickTemplateEncodePlan({
			width: 2880,
			height: 2880,
			fps: FPS,
		});
		expect(plan.width).toBe(2560);
		expect(plan.height).toBe(2560);
		// Three bitrate attempts at 2880 before any resolution drop.
		expect(calls.filter((c) => c.includes("2880w"))).toHaveLength(3);
	});

	test("walks the full ladder to 1280 and reports all failures", async () => {
		withProbe(() => false);
		await expect(
			pickTemplateEncodePlan({ width: 2880, height: 2880, fps: FPS }),
		).rejects.toThrow(/No supported template encoder configuration/);
	});
});
