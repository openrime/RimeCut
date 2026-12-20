import { expect, test } from "bun:test";
import { acquireRuntimeSession } from "./runtime-session-acquisition";
import {
	resetProjectLoadingProgress,
	subscribeProjectLoadingProgress,
} from "@/lib/project/loading-progress";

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

test("opens session media concurrently and reports media loading progress", async () => {
	resetProjectLoadingProgress();
	const progress: string[] = [];
	const unsub = subscribeProjectLoadingProgress((msg) => progress.push(msg));
	try {
		const started: string[] = [];
		const gates = new Map([
			["m1", Promise.withResolvers<void>()],
			["m2", Promise.withResolvers<void>()],
			["m3", Promise.withResolvers<void>()],
		]);
		const lease = {
			engine: {
				openSession: async () => ({
					openMedia: async (source: { mediaId: string }) => {
						started.push(source.mediaId);
						await gates.get(source.mediaId)?.promise;
						return { mediaId: source.mediaId, descriptorVersion: 1 };
					},
					dispose: async () => undefined,
				}),
			},
			dispose: () => undefined,
		};

		const pending = acquireRuntimeSession({
			createLease: async () => lease as never,
			document: {} as never,
			media: [
				{
					mediaId: "m1",
					kind: "native-path",
					locator: "D:/clips/alpha.mp4",
					telemetry: { name: "alpha.mp4" },
				},
				{
					mediaId: "m2",
					kind: "native-path",
					locator: "D:/clips/beta.rimv",
					telemetry: { name: "beta.rimv" },
				},
				{
					mediaId: "m3",
					kind: "native-path",
					locator: "D:/clips/gamma.insv",
					telemetry: { name: "gamma.insv" },
				},
			],
			isCancelled: () => false,
			publish: () => undefined,
		});

		for (let i = 0; i < 5 && started.length < 3; i++) {
			await Promise.resolve();
		}
		// All 3 media opens must be in flight simultaneously (limit is 4)
		expect(started).toEqual(["m1", "m2", "m3"]);

		for (const gate of gates.values()) gate.resolve();
		const result = await pending;
		expect(result).not.toBeNull();
		expect(
			progress.some((entry) => entry.includes("Opening media: alpha.mp4")),
		).toBe(true);
		expect(
			progress.some((entry) => entry.includes("Opened media: gamma.insv")),
		).toBe(true);
	} finally {
		unsub();
	}
});
