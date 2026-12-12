type GuardState = { bindings: object; failure: Error | null };

const states = new WeakMap<object, GuardState>();

export function isFatalCompositorError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : error;
	return (
		typeof message === "string" &&
		message.includes("WASM compositor trapped during ")
	);
}

export function getCompositorFailure(bindings: object): Error | null {
	return states.get(bindings)?.failure ?? null;
}

/** A WASM trap does not unwind Rust borrows. This instance cannot be reused. */
export function guardCompositorBindings<T extends object>(bindings: T): T {
	const existing = states.get(bindings);
	if (existing) return existing.bindings as T;
	const guarded = { ...bindings };
	const state: GuardState = { bindings: guarded, failure: null };
	states.set(bindings, state);
	states.set(guarded, state);
	for (const [name, value] of Object.entries(bindings)) {
		if (typeof value !== "function") continue;
		const failed = (error: unknown): never => {
			if (error instanceof WebAssembly.RuntimeError && !state.failure) {
				const panic = Reflect.get(globalThis, "__wasmPanic");
				state.failure = new Error(
					`WASM compositor trapped during ${name}: ${typeof panic === "string" ? panic : error.message}. Reload the editor to create a new runtime`,
					{ cause: error },
				);
				state.failure.name = "CompositorRuntimeError";
				// Notify the Worker host even when an intermediate caller catches
				// the rejection (e.g. an export job or optional readback).
				if (
					Object.prototype.toString.call(globalThis) ===
						"[object DedicatedWorkerGlobalScope]" &&
					typeof globalThis.reportError === "function"
				) {
					globalThis.reportError(state.failure);
				}
			}
			throw state.failure ?? error;
		};
		Reflect.set(guarded, name, (...args: unknown[]) => {
			if (state.failure) throw state.failure;
			try {
				const result = Reflect.apply(value, bindings, args);
				return result instanceof Promise ? result.catch(failed) : result;
			} catch (error) {
				return failed(error);
			}
		});
	}
	return guarded;
}
