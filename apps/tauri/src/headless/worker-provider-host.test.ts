import { describe, expect, test } from "bun:test";
import type { RuntimeProviderFactory } from "@rimecut/api/headless/host";
import { createWorkerProviderHost } from "./worker-provider-host";
import type { WorkerProviderRequest } from "./worker-provider-protocol";

const descriptor = {
	providerId: "org.rimecut.test.tracking",
	capability: "vision.tracking.point/v1",
	capabilityVersion: "v1",
	priority: "fallback" as const,
	platforms: ["web" as const],
	compatibility: { nested: { a: 1, b: 2 } },
};

function setup() {
	const events: string[] = [];
	const implementations: object[] = [];
	const failures = new Set<string>();
	const factory: RuntimeProviderFactory = {
		descriptor,
		async acquire(context) {
			const id = `${context.sessionId}:${implementations.length}`;
			events.push(`acquire:${id}:${context.platform}`);
			if (failures.has("acquire")) throw new Error("acquire failed");
			const implementation = { id };
			implementations.push(implementation);
			const lifecycle = async (operation: string) => {
				events.push(`${operation}:${id}`);
				if (failures.has(operation)) throw new Error(`${operation} failed`);
			};
			return {
				descriptor,
				implementation,
				activate: () => lifecycle("activate"),
				drain: () => lifecycle("drain"),
				deactivate: () => lifecycle("deactivate"),
				dispose: () => lifecycle("dispose"),
			};
		},
	};
	const host = createWorkerProviderHost([factory], "web");
	let nextId = 0;
	const send = (
		sessionId: string,
		leaseId: string,
		operation: WorkerProviderRequest["operation"],
		override = {},
	) =>
		host.handle({
			requestId: String(++nextId),
			sessionId,
			leaseId,
			descriptor,
			operation,
			...override,
		});
	return { host, send, events, implementations, failures };
}

describe("Worker provider host", () => {
	test("does not advertise or acquire factories for another platform", async () => {
		let acquired = false;
		const foreign = { ...descriptor, platforms: ["windows" as const] };
		const host = createWorkerProviderHost(
			[
				{
					descriptor: foreign,
					async acquire() {
						acquired = true;
						throw new Error("must not acquire");
					},
				},
			],
			"macos",
		);
		expect(host.descriptors).toEqual([]);
		host.openSession("one");
		const completion = await host.handle({
			requestId: "1",
			sessionId: "one",
			leaseId: "lease",
			descriptor: foreign,
			operation: "acquire",
		});
		expect(completion.error).toBeDefined();
		expect(acquired).toBe(false);
		await host.close();
	});
	test("owns real independent leases per session; candidate acquisition is not activation", async () => {
		const { host, send, implementations, events } = setup();
		const first = host.openSession("one");
		const second = host.openSession("two");
		expect(host.descriptors).toEqual([descriptor]);
		expect((await send("one", "lease", "acquire")).error).toBeUndefined();
		expect((await send("two", "lease", "acquire")).error).toBeUndefined();
		expect(first.size).toBe(0);
		await send("one", "lease", "activate");
		await send("two", "lease", "activate");
		expect(first.get(descriptor.capability)?.implementation).toBe(
			implementations[0],
		);
		expect(second.get(descriptor.capability)?.implementation).toBe(
			implementations[1],
		);
		await host.disposeSession("one");
		expect(first.size).toBe(0);
		expect(second.size).toBe(1);
		expect(events.filter((event) => event.startsWith("dispose:"))).toEqual([
			"dispose:one:0",
		]);
		await host.close();
		expect(second.size).toBe(0);
	});

	test("rollback reactivation restores old binding; stale deactivate/dispose cannot remove new binding", async () => {
		const { host, send, implementations, failures, events } = setup();
		const active = host.openSession("one");
		await send("one", "old", "acquire");
		await send("one", "old", "activate");
		await send("one", "candidate", "acquire");
		expect(active.get(descriptor.capability)?.implementation).toBe(
			implementations[0],
		);
		await send("one", "old", "drain");
		await send("one", "old", "deactivate");
		failures.add("activate");
		expect((await send("one", "candidate", "activate")).error?.message).toBe(
			"activate failed",
		);
		expect(active.size).toBe(0);
		await send("one", "candidate", "dispose");
		failures.clear();
		await send("one", "old", "activate");
		expect(active.get(descriptor.capability)?.implementation).toBe(
			implementations[0],
		);
		await send("one", "new", "acquire");
		await send("one", "new", "activate");
		await send("one", "old", "deactivate");
		await send("one", "old", "dispose");
		await send("one", "old", "dispose");
		expect(active.get(descriptor.capability)?.implementation).toBe(
			implementations[2],
		);
		expect(events.filter((event) => event === "dispose:one:0")).toHaveLength(1);
		await host.close();
	});

	test("validates exact descriptors, session ownership, operations and unique lease ids", async () => {
		const { host, send, events } = setup();
		host.openSession("one");
		for (const changed of [
			{ ...descriptor, providerId: "arbitrary" },
			{ ...descriptor, priority: "primary" },
			{ ...descriptor, platforms: ["windows"] },
			{ ...descriptor, compatibility: { nested: { a: 1, b: 3 } } },
			{ ...descriptor, extra: true },
		])
			expect(
				(await send("one", "bad", "acquire", { descriptor: changed })).error,
			).toBeDefined();
		expect((await send("missing", "bad", "acquire")).error).toBeDefined();
		expect(
			(await send("one", "bad", "unknown" as "acquire")).error,
		).toBeDefined();
		expect(events).toHaveLength(0);
		// Object member order is not part of descriptor identity.
		const reordered = {
			...descriptor,
			compatibility: { nested: { b: 2, a: 1 } },
		};
		expect(
			(await send("one", "good", "acquire", { descriptor: reordered })).error,
		).toBeUndefined();
		expect((await send("one", "good", "acquire")).error).toBeDefined();
		await send("one", "good", "dispose");
		expect((await send("one", "good", "acquire")).error).toBeDefined();
		expect((await send("one", "good", "activate")).error).toBeDefined();
		await host.close();
	});

	test("failed acquisition is reported and failed disposal is attempted exactly once", async () => {
		const { host, send, failures, events } = setup();
		const active = host.openSession("one");
		failures.add("acquire");
		expect(await send("one", "failed", "acquire")).toMatchObject({
			sessionId: "one",
			requestId: "1",
			error: { message: "acquire failed" },
		});
		failures.clear();
		await send("one", "good", "acquire");
		await send("one", "good", "activate");
		failures.add("dispose");
		expect((await send("one", "good", "dispose")).error?.message).toBe(
			"dispose failed",
		);
		expect(active.size).toBe(0);
		await send("one", "good", "dispose");
		await host.close();
		expect(events.filter((event) => event.startsWith("dispose:"))).toHaveLength(
			1,
		);
		expect((await send("one", "late", "acquire")).error).toBeDefined();
		expect(() => host.openSession("late")).toThrow();
	});

	test("transport cleanup waits for in-flight acquisition and drains all sessions even on errors", async () => {
		let resolve!: () => void;
		const gate = new Promise<void>((done) => {
			resolve = done;
		});
		let disposed = 0;
		const host = createWorkerProviderHost(
			[
				{
					descriptor,
					async acquire() {
						await gate;
						return {
							descriptor,
							implementation: {},
							async activate() {},
							async drain() {},
							async deactivate() {},
							async dispose() {
								disposed++;
								throw new Error("release failed");
							},
						};
					},
				},
			],
			"web",
		);
		host.openSession("one");
		host.openSession("two");
		const acquire = (sessionId: string) =>
			host.handle({
				requestId: sessionId,
				sessionId,
				leaseId: "lease",
				descriptor,
				operation: "acquire",
			});
		const pending = [acquire("one"), acquire("two")];
		const closing = host.close();
		resolve();
		await Promise.all(pending);
		await expect(closing).rejects.toThrow();
		expect(disposed).toBe(2);
		await host.close().catch(() => undefined);
		expect(disposed).toBe(2);
	});
});
