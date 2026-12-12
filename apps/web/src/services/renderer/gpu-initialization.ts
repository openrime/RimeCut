import { createPromiseResolvers } from "@/utils/promise";

export interface GpuInitializationOptions {
	initialize: () => Promise<void>;
	timeoutMs: number;
	onAvailable: () => void;
	onUnavailable?: (error: unknown) => void;
	onTimeout: () => void;
}

export interface GpuInitialization {
	promise: Promise<void>;
	addAvailableListener: (listener: () => void) => () => void;
}

export function createGpuInitialization({
	initialize,
	timeoutMs,
	onAvailable,
	onUnavailable,
	onTimeout,
}: GpuInitializationOptions): GpuInitialization {
	const { promise, resolve: resolveInitialization } =
		createPromiseResolvers<void>();
	const listeners = new Set<() => void>();
	let state: "pending" | "available" | "failed" = "pending";
	const timeout = setTimeout(() => {
		try {
			onTimeout();
		} catch {
			// Timeout diagnostics must not block the degraded-mode gate.
		}
		resolveInitialization();
	}, timeoutMs);

	const addAvailableListener = (listener: () => void) => {
		if (state === "available") {
			try {
				listener();
			} catch {
				// A stale subscriber must not affect later initialization calls.
			}
			return () => {};
		}
		if (state === "failed") return () => {};
		listeners.add(listener);
		return () => listeners.delete(listener);
	};

	void Promise.resolve()
		.then(initialize)
		.then(
			() => {
				clearTimeout(timeout);
				state = "available";
				try {
					onAvailable();
				} catch {
					// Availability observers must not block shared initialization.
				}
				for (const listener of listeners) {
					try {
						listener();
					} catch {
						// One stale subscriber must not block shared initialization.
					}
				}
				listeners.clear();
				resolveInitialization();
			},
			(error: unknown) => {
				clearTimeout(timeout);
				state = "failed";
				try {
					onUnavailable?.(error);
				} catch {
					// Failure diagnostics must not block shared initialization.
				}
				listeners.clear();
				resolveInitialization();
			},
		);

	return { promise, addAvailableListener };
}
