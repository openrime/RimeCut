import { describe, expect, test } from "bun:test";
import { buildGaugeChannelOptions } from "../gauge-data-tab";

describe("gauge data helpers", () => {
	test("builds A/B options and filters unavailable A channels", () => {
		const options = buildGaugeChannelOptions({
			availableChannels: ["speed", "heading"],
			defaultBindings: { value: "speed" },
		});
		expect(
			options
				.filter((item) => item.group === "a" && !item.disabled)
				.map((item) => item.value),
		).toEqual(["speed", "heading"]);
		expect(
			options.filter((item) => item.group === "b").map((item) => item.value),
		).toEqual(["view-pan", "view-tilt", "view-roll", "view-fov"]);
		expect(options.find((item) => item.value === "speed")?.selected).toBe(true);
		expect(options.find((item) => item.value === "altitude")?.disabled).toBe(
			true,
		);
	});
});
