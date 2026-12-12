import { expect, test } from "bun:test";
import {
	detachPreviewSurface,
	WorkerPreviewSurfaceController,
} from "@/services/renderer/preview-surface-lifecycle";

test("treats an already disposed session as detached", async () => {
	await expect(
		detachPreviewSurface({
			detachSurface() {
				throw new Error("session-disposed");
			},
		}),
	).resolves.toBeUndefined();
});

test("propagates unrelated detach failures", async () => {
	await expect(
		detachPreviewSurface({
			detachSurface: async () => {
				throw new Error("transport-failed");
			},
		}),
	).rejects.toThrow("transport-failed");
});

function deferred() {
	let resolve!: () => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<void>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

test("GPU attach failure detaches before switching once per session", async () => {
	const controller = new WorkerPreviewSurfaceController();
	const events: string[] = [];
	const cleanup = deferred();
	const session = {
		detachSurface: async (surfaceId: string) => {
			events.push(`detach:${surfaceId}`);
			await cleanup.promise;
		},
	};
	const error = new Error("No WebGPU adapter is available");
	const attach = controller.attach({
		session,
		attach: async () => {
			throw error;
		},
		isCurrent: () => true,
		onReady: () => events.push("ready"),
		onFallback: (reason) => {
			expect(reason).toBe(error);
			events.push("fallback");
		},
	});
	await Promise.resolve();
	expect(events).toEqual(["detach:preview"]);
	cleanup.resolve();
	await attach;
	expect(events).toEqual(["detach:preview", "fallback"]);
	expect(controller.canUse(session)).toBe(false);
	expect(controller.canUse({ detachSurface() {} })).toBe(true);
});

test("decode routing waits for attachment and releases the actual owner", async () => {
	const controller = new WorkerPreviewSurfaceController();
	const pending = deferred();
	const session = { detachSurface() {} };
	const replacement = { detachSurface() {} };
	expect(controller.isReady(session)).toBe(false);
	const attaching = controller.attach({
		session,
		attach: () => pending.promise,
		isCurrent: () => true,
		onReady() {},
		onFallback() {},
	});
	expect(controller.isReady(session)).toBe(false);
	pending.resolve();
	await attaching;
	expect(controller.isReady(session)).toBe(true);
	expect(controller.isReady(replacement)).toBe(false);
	controller.release(replacement);
	expect(controller.isReady(session)).toBe(true);
	controller.release(session);
	expect(controller.isReady(session)).toBe(false);
});

test("successful worker attach keeps worker routing and marks ready", async () => {
	const controller = new WorkerPreviewSurfaceController();
	const events: string[] = [];
	const session = {
		detachSurface() {
			events.push("detach");
		},
	};
	await controller.attach({
		session,
		attach: async () => {},
		isCurrent: () => true,
		onReady: () => events.push("ready"),
		onFallback: () => events.push("fallback"),
	});
	expect(events).toEqual(["ready"]);
	expect(controller.canUse(session)).toBe(true);
});

test("a stale successful attach cannot mark the replacement surface ready", async () => {
	const controller = new WorkerPreviewSurfaceController();
	const pending = deferred();
	const events: string[] = [];
	let current = true;
	const attach = controller.attach({
		session: {
			detachSurface() {
				events.push("detach");
			},
		},
		attach: () => pending.promise,
		isCurrent: () => current,
		onReady: () => events.push("ready"),
		onFallback: () => events.push("fallback"),
	});
	current = false;
	pending.resolve();
	await attach;
	expect(events).toEqual([]);
});

test("a stale attach rejection cannot switch the replacement surface", async () => {
	const controller = new WorkerPreviewSurfaceController();
	const pending = deferred();
	const events: string[] = [];
	const session = {
		detachSurface() {
			events.push("detach");
		},
	};
	let current = true;
	const attach = controller.attach({
		session,
		attach: () => pending.promise,
		isCurrent: () => current,
		onReady: () => events.push("ready"),
		onFallback: () => events.push("fallback"),
	});
	current = false;
	pending.reject(new Error("No WebGPU adapter is available"));
	await attach;
	expect(events).toEqual([]);
	expect(controller.canUse(session)).toBe(true);
});

test("session replacement during failed attach cleanup cannot trigger fallback", async () => {
	const controller = new WorkerPreviewSurfaceController();
	const cleanup = deferred();
	const session = { detachSurface: () => cleanup.promise };
	let current = true;
	let switched = false;
	const attach = controller.attach({
		session,
		attach: async () => {
			throw new Error("No WebGPU adapter is available");
		},
		isCurrent: () => current,
		onReady: () => {},
		onFallback: () => {
			switched = true;
		},
	});
	await Promise.resolve();
	current = false;
	cleanup.resolve();
	await attach;
	expect(switched).toBe(false);
	expect(controller.canUse(session)).toBe(true);
});

test("unrelated attach failures and failed fallback cleanup remain errors", async () => {
	const controller = new WorkerPreviewSurfaceController();
	for (const [attachError, detachError, expected] of [
		["transport-failed", null, "transport-failed"],
		["No WebGPU adapter is available", "detach-failed", "detach-failed"],
	] as const) {
		await expect(
			controller.attach({
				session: {
					detachSurface() {
						if (detachError) throw new Error(detachError);
					},
				},
				attach: async () => {
					throw new Error(attachError);
				},
				isCurrent: () => true,
				onReady: () => {},
				onFallback: () => {
					throw new Error("unexpected fallback");
				},
			}),
		).rejects.toThrow(expected);
	}
});
