/**
 * Worker-realm binary plugin bridge.
 *
 * The Worker cannot reach `__TAURI_INTERNALS__`; binary invocations travel to
 * the main thread over the existing native-invoke channel. Providers receive a
 * forwarding function at `initRuntime` time, so the executor is resolved on
 * every call instead of being captured before the handler exists.
 */
export type WorkerNativeBinaryInvoke = (
	pluginId: string,
	command: string,
	payload: Uint8Array,
) => Promise<Uint8Array>;

let executor: WorkerNativeBinaryInvoke | null = null;

export function setWorkerNativeBinaryInvoke(
	next: WorkerNativeBinaryInvoke | null,
): void {
	executor = next;
}

export function getWorkerNativeBinaryInvoke(): WorkerNativeBinaryInvoke | null {
	return executor;
}
