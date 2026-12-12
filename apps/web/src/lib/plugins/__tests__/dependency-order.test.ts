import { describe, expect, test } from "bun:test";
import { resolveFeatureOrder } from "../dependency-order";

describe("resolveFeatureOrder", () => {
	test("preserves discovery order while promoting satisfied dependencies", () => {
		const result = resolveFeatureOrder([
			{ id: "panorama", requires: ["stabilizer"] },
			{ id: "map-view", requires: [] },
			{ id: "stabilizer", requires: [] },
			{ id: "tracking", requires: [] },
		]);
		expect(result.ordered.map((feature) => feature.id)).toEqual([
			"map-view",
			"stabilizer",
			"tracking",
			"panorama",
		]);
		expect(result.blocked).toEqual([]);
	});

	test("leaves missing and cyclic dependencies blocked", () => {
		const result = resolveFeatureOrder([
			{ id: "missing", requires: ["not-installed"] },
			{ id: "cycle-a", requires: ["cycle-b"] },
			{ id: "cycle-b", requires: ["cycle-a"] },
		]);
		expect(result.ordered).toEqual([]);
		expect(result.blocked.map((feature) => feature.id)).toEqual([
			"missing",
			"cycle-a",
			"cycle-b",
		]);
	});
});
