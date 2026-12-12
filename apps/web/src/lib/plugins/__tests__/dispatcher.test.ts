import { afterEach, describe, expect, test } from "bun:test";
import { InjectionDispatcher } from "../dispatcher";

const originalConsoleError = console.error;

afterEach(() => {
	console.error = originalConsoleError;
});

describe("InjectionDispatcher", () => {
	test("orders handlers by priority and isolates a failing handler", () => {
		console.error = () => {};
		const dispatcher = new InjectionDispatcher();
		dispatcher.register({
			featureId: "late",
			point: "media.typeDetect",
			priority: 20,
			handle: () => ({ mediaType: "audio" }),
		});
		dispatcher.register({
			featureId: "broken",
			point: "media.typeDetect",
			priority: 10,
			handle: () => {
				throw new Error("broken plugin");
			},
		});
		dispatcher.register({
			featureId: "early",
			point: "media.typeDetect",
			priority: 0,
			handle: () => ({ mediaType: "video" }),
		});

		expect(
			dispatcher.dispatch("media.typeDetect", {
				fileName: "clip.custom",
				source: { kind: "native-path", path: "/tmp/clip.custom" },
			}),
		).toEqual([{ mediaType: "video" }, { mediaType: "audio" }]);
	});

	test("isolates asynchronous rejection without dropping later results", async () => {
		console.error = () => {};
		const dispatcher = new InjectionDispatcher();
		dispatcher.register({
			featureId: "rejected",
			point: "media.probe",
			handle: async () => {
				throw new Error("probe failed");
			},
		});
		dispatcher.register({
			featureId: "healthy",
			point: "media.probe",
			handle: async () => ({ gps: { hasGps: true } }),
		});

		const results = await dispatcher.dispatchAsync("media.probe", {
			id: "asset",
			source: { kind: "file", file: new File([], "clip.mp4") },
			width: 1920,
			height: 1080,
			duration: 10,
			mediaType: "video",
		});
		expect(results).toEqual([{ gps: { hasGps: true } }]);
	});

	test("unregisterFeature removes only the selected feature", () => {
		const dispatcher = new InjectionDispatcher();
		for (const featureId of ["first", "second"]) {
			dispatcher.register({
				featureId,
				point: "clip.params",
				handle: () => [],
			});
		}
		dispatcher.unregisterFeature("first");
		expect(dispatcher.has("clip.params")).toBe(true);
		dispatcher.unregisterFeature("second");
		expect(dispatcher.has("clip.params")).toBe(false);
	});

	test("notifies subscribers when handlers are registered, unregistered, or cleared", () => {
		const dispatcher = new InjectionDispatcher();
		let notifications = 0;
		const unsubscribe = dispatcher.subscribe(() => {
			notifications += 1;
		});

		dispatcher.register({
			featureId: "feature-a",
			point: "clip.params",
			handle: () => [],
		});
		expect(notifications).toBe(1);

		dispatcher.unregisterFeature("feature-a");
		expect(notifications).toBe(2);

		dispatcher.clear();
		expect(notifications).toBe(3);

		unsubscribe();
		dispatcher.register({
			featureId: "feature-b",
			point: "clip.params",
			handle: () => [],
		});
		expect(notifications).toBe(3);
	});

	test("synthesizes rejection notice when media.sourceAdmission handler throws", async () => {
		console.error = () => {};
		const dispatcher = new InjectionDispatcher();
		dispatcher.register({
			featureId: "failing-plugin",
			point: "media.sourceAdmission",
			handle: async () => {
				throw new Error("Admission parser failed");
			},
		});

		const results = await dispatcher.dispatchAsync("media.sourceAdmission", {
			fileName: "corrupt.mp4",
			source: { kind: "file", file: new File([], "corrupt.mp4") },
			reader: {} as never,
		});

		expect(results).toHaveLength(1);
		expect(results[0]?.claimed).toBe(true);
		expect(results[0]?.admitted).toBe(false);
		expect(results[0]?.rejection?.cause).toBe("Admission parser failed");
		expect(results[0]?.rejection?.status).toBe("invalid");
	});
});
