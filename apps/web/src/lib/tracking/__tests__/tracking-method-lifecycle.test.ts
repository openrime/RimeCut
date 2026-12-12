import { expect, test } from "bun:test";
import type {
	TrackingMethod,
	TrackingMethodConfig,
} from "@rimecut/tracking-contract";
import { initializeTrackingMethod } from "../tracking-method-lifecycle";

function createMethod(init: () => Promise<void>) {
	let disposed = false;
	const method: TrackingMethod = {
		kind: "shared",
		init,
		async startTracking() {},
		stopTracking() {},
		consumeResult() {
			return null;
		},
		async tick() {},
		dispose() {
			disposed = true;
		},
	};
	return { method, wasDisposed: () => disposed };
}

const config = {} as TrackingMethodConfig;

test("does not publish a method that was canceled during async initialization", async () => {
	let resolveInit!: () => void;
	const { method, wasDisposed } = createMethod(
		() =>
			new Promise<void>((resolve) => {
				resolveInit = resolve;
			}),
	);
	let canceled = false;
	const initialized = initializeTrackingMethod(method, config, () => canceled);
	canceled = true;
	resolveInit();

	expect(await initialized).toBeNull();
	expect(wasDisposed()).toBe(true);
});

test("publishes an initialized method when its lifecycle is still current", async () => {
	const { method, wasDisposed } = createMethod(async () => {});

	expect(await initializeTrackingMethod(method, config, () => false)).toBe(
		method,
	);
	expect(wasDisposed()).toBe(false);
});
