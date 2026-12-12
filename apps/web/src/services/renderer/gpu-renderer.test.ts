import { expect, test } from "bun:test";
import { createGpuInitialization } from "./gpu-initialization";

function deferred<T>() {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	return { promise, resolve, reject };
}

test("resolves degraded mode after timeout and accepts late success", async () => {
	const pending = deferred<void>();
	let available = false;
	let degraded = true;
	let timeoutCount = 0;
	const initialization = createGpuInitialization({
		initialize: () => pending.promise,
		timeoutMs: 10,
		onAvailable: () => {
			available = true;
			degraded = false;
		},
		onTimeout: () => {
			timeoutCount += 1;
		},
	});

	await initialization.promise;
	expect(degraded).toBe(true);
	pending.resolve();
	await new Promise((resolve) => setTimeout(resolve, 0));

	expect(available).toBe(true);
	expect(degraded).toBe(false);
	expect(timeoutCount).toBe(1);
});

test("clears the timeout when initialization resolves early", async () => {
	let timeoutCount = 0;
	const initialization = createGpuInitialization({
		initialize: async () => {},
		timeoutMs: 10,
		onAvailable: () => {},
		onTimeout: () => {
			timeoutCount += 1;
		},
	});

	await initialization.promise;
	await new Promise((resolve) => setTimeout(resolve, 20));

	expect(timeoutCount).toBe(0);
});

test("clears the timeout when initialization rejects", async () => {
	let timeoutCount = 0;
	let unavailable: unknown;
	const initialization = createGpuInitialization({
		initialize: async () => {
			throw new Error("no adapter");
		},
		timeoutMs: 10,
		onAvailable: () => {},
		onUnavailable: (error) => {
			unavailable = error;
		},
		onTimeout: () => {
			timeoutCount += 1;
		},
	});

	await initialization.promise;
	await new Promise((resolve) => setTimeout(resolve, 20));

	expect(unavailable).toBeInstanceOf(Error);
	expect(timeoutCount).toBe(0);
});

test("notifies active listeners and releases unsubscribed listeners", async () => {
	const pending = deferred<void>();
	const listeners: string[] = [];
	const initialization = createGpuInitialization({
		initialize: () => pending.promise,
		timeoutMs: 10,
		onAvailable: () => {},
		onTimeout: () => {},
	});

	const unsubscribeFirst = initialization.addAvailableListener(() =>
		listeners.push("first"),
	);
	initialization.addAvailableListener(() => listeners.push("second"));
	unsubscribeFirst();
	pending.resolve();
	await initialization.promise;
	await Promise.resolve();

	expect(listeners).toEqual(["second"]);
});

test("isolates failing availability listeners", async () => {
	const listeners: string[] = [];
	const initialization = createGpuInitialization({
		initialize: async () => {},
		timeoutMs: 10,
		onAvailable: () => {},
		onTimeout: () => {},
	});

	initialization.addAvailableListener(() => {
		throw new Error("listener failed");
	});
	initialization.addAvailableListener(() => listeners.push("second"));
	await initialization.promise;

	expect(listeners).toEqual(["second"]);
});

test("notifies subscribers added after successful initialization", async () => {
	const initialization = createGpuInitialization({
		initialize: async () => {},
		timeoutMs: 10,
		onAvailable: () => {},
		onTimeout: () => {},
	});

	await initialization.promise;
	const listeners: string[] = [];
	initialization.addAvailableListener(() => listeners.push("late"));

	expect(listeners).toEqual(["late"]);
});

test("does not retain subscribers after initialization rejection", async () => {
	const initialization = createGpuInitialization({
		initialize: async () => {
			throw new Error("no adapter");
		},
		timeoutMs: 10,
		onAvailable: () => {},
		onTimeout: () => {},
	});

	await initialization.promise;
	const listeners: string[] = [];
	initialization.addAvailableListener(() => listeners.push("late"));

	expect(listeners).toEqual([]);
});
