import type { RimeCutPlatform } from "@rimecut/api";
import type { HeadlessEngine } from "@rimecut/api/headless";
import type { WorkerNativeBinaryInvoke } from "./worker-native-binary";
import { createWorkerHeadlessEngine } from "./worker-adapter";

export interface RuntimeEngineLease {
	readonly engine: HeadlessEngine;
	dispose(): void | Promise<void>;
}

export async function createRuntimeEngine(nativeHost?: {
	readonly platform: RimeCutPlatform;
	readonly invokeBinary: WorkerNativeBinaryInvoke;
	readonly invoke?: (
		pluginId: string,
		command: string,
		payload?: unknown,
	) => Promise<unknown>;
}): Promise<RuntimeEngineLease> {
	const worker = new Worker(new URL("./headless.worker.ts", import.meta.url), {
		type: "module",
		name: "rimecut-headless",
	});
	try {
		if (nativeHost)
			worker.postMessage({
				kind: "native-binary-host",
				platform: nativeHost.platform,
			});
		return {
			engine: await createWorkerHeadlessEngine(worker, {
				nativeInvoke: nativeHost?.invoke,
				nativeInvokeBinary: nativeHost?.invokeBinary,
			}),
			dispose() {
				worker.terminate();
			},
		};
	} catch (error) {
		worker.terminate();
		throw error;
	}
}
