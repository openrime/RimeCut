import { describe, expect, test } from "bun:test";
import type { RimeCutFeatureModule } from "@rimecut/api";
import { loadAndValidateCandidates, type PluginCandidate } from "../loader";
import {
	resetProjectLoadingProgress,
	subscribeProjectLoadingProgress,
} from "@/lib/project/loading-progress";

function makeModule(id: string, name = id): RimeCutFeatureModule {
	return {
		id,
		name,
		getHandlers: () => [],
	};
}

describe("loadAndValidateCandidates concurrency and priority", () => {
	test("imports distinct plugin IDs concurrently while preserving candidate order and same-ID fallback", async () => {
		resetProjectLoadingProgress();
		const progress: string[] = [];
		const unsub = subscribeProjectLoadingProgress((msg) => progress.push(msg));
		try {
			const gateA = Promise.withResolvers<RimeCutFeatureModule>();
			const gateB = Promise.withResolvers<RimeCutFeatureModule>();
			const started: string[] = [];

			const candidates: PluginCandidate[] = [
				{
					manifest: { id: "plugin-a", type: "content", apiVersion: "^0.5.0" },
					source: "test:plugin-a",
					load: () => {
						started.push("plugin-a");
						return gateA.promise;
					},
				},
				{
					manifest: { id: "plugin-b", type: "content", apiVersion: "^0.5.0" },
					source: "test:plugin-b-primary-broken",
					load: async () => {
						started.push("plugin-b-primary");
						throw new Error("primary failed");
					},
				},
				{
					manifest: { id: "plugin-b", type: "content", apiVersion: "^0.5.0" },
					source: "test:plugin-b-fallback",
					load: () => {
						started.push("plugin-b-fallback");
						return gateB.promise;
					},
				},
				{
					manifest: { id: "plugin-a", type: "content", apiVersion: "^0.5.0" },
					source: "test:plugin-a-duplicate",
					load: async () => {
						started.push("plugin-a-duplicate");
						return makeModule("plugin-a", "Duplicate A");
					},
				},
			];

			const pending = loadAndValidateCandidates(candidates, "windows", true);
			await Promise.resolve();
			// Distinct IDs start in parallel without waiting for plugin-a to settle
			expect(started).toContain("plugin-a");
			expect(started).toContain("plugin-b-primary");

			// Resolve plugin-b before plugin-a to verify output still preserves candidate order
			gateB.resolve(makeModule("plugin-b", "Plugin B"));
			await Promise.resolve();
			gateA.resolve(makeModule("plugin-a", "Plugin A"));

			const accepted = await pending;
			expect(accepted.map((item) => item.source)).toEqual([
				"test:plugin-a",
				"test:plugin-b-fallback",
			]);
			expect(started).not.toContain("plugin-a-duplicate");
			expect(
				progress.some((entry) => entry.includes("Loaded plugin: Plugin A")),
			).toBe(true);
			expect(
				progress.some((entry) => entry.includes("Loaded plugin: Plugin B")),
			).toBe(true);
		} finally {
			unsub();
		}
	});
});
