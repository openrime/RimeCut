import { expect, test } from "bun:test";
import { acquireRuntimeSession } from "./runtime-session-acquisition";

test("cancelled acquisition disposes a late session and never publishes it", async () => {
	const events: string[] = [];
	let cancelled = false;
	const lease = {
		engine: {
			openSession: async () => {
				cancelled = true;
				return {
					openMedia: async () => undefined,
					dispose: async () => {
						events.push("session:dispose");
					},
				};
			},
		},
		dispose: () => {
			events.push("lease:dispose");
		},
	};

	const acquisition = acquireRuntimeSession({
		createLease: async () => lease as never,
		document: {} as never,
		media: [],
		isCancelled: () => cancelled,
		publish: () => events.push("publish"),
	});
	await acquisition;

	expect(events).toEqual(["session:dispose", "lease:dispose"]);
});

test("failed session cleanup still waits for its asynchronous lease teardown", async () => {
	const events: string[] = [];
	let cancelled = false;
	const lease = {
		engine: {
			openSession: async () => {
				cancelled = true;
				return {
					dispose: async () => {
						events.push("session");
						throw new Error("session cleanup failed");
					},
				};
			},
		},
		dispose: async () => {
			await Promise.resolve();
			events.push("lease");
		},
	};
	await expect(
		acquireRuntimeSession({
			createLease: async () => lease as never,
			document: {} as never,
			media: [],
			isCancelled: () => cancelled,
			publish: () => events.push("publish"),
		}),
	).rejects.toThrow("session cleanup failed");
	expect(events).toEqual(["session", "lease"]);
});
