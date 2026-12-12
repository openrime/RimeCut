import { describe, expect, test, vi } from "bun:test";
import { RetainedProbeRegistry } from "./native-probe-registry";

describe("RetainedProbeRegistry", () => {
	test("closes replaced and failed claims exactly once", async () => {
		const closed: string[] = [];
		const registry = new RetainedProbeRegistry(async (id) => {
			closed.push(id);
		}, 1_000);
		registry.retain("source", "probe-1");
		registry.retain("source", "probe-2");
		expect(closed).toEqual(["probe-1"]);

		const claim = registry.claim("source");
		expect(claim?.probeId).toBe("probe-2");
		await claim?.release();
		await claim?.release();
		expect(closed).toEqual(["probe-1", "probe-2"]);
		expect(registry.size).toBe(0);
	});

	test("does not close ownership after a completed transfer", async () => {
		const closed: string[] = [];
		const registry = new RetainedProbeRegistry(async (id) => {
			closed.push(id);
		});
		registry.retain("source", "probe");
		const claim = registry.claim("source");
		claim?.complete();
		await claim?.release();
		await registry.clear();
		expect(closed).toEqual([]);
	});

	// This test exercises the real expiration timer path (the retention
	// timeout is the behavior under test); deterministic fake timers are not
	// available in the pinned Bun, so we await the close callback signal
	// instead of guessing a duration.
	test("expires unclaimed probes", async () => {
		const { promise: closedSignal, resolve: probeClosed } =
			Promise.withResolvers<void>();
		const closed: string[] = [];
		const registry = new RetainedProbeRegistry(async (id) => {
			closed.push(id);
			probeClosed();
		}, 1);
		registry.retain("source", "probe");
		await closedSignal;
		expect(closed).toEqual(["probe"]);
		expect(registry.size).toBe(0);
	});
});
