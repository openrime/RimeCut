import { expect, test } from "bun:test";
import path from "node:path";
import { resolveConfig } from "vite";
import { resolveTauriBuildPlatform } from "../build-platform";
import { createRuntimeProviderFactories } from "../src/headless/runtime-providers";
import { createWorkerProviderHost } from "../src/headless/worker-provider-host";

test("Vite embeds a concrete desktop platform even without Tauri CLI environment", async () => {
	const root = path.resolve(import.meta.dir, "..");
	const config = await resolveConfig(
		{ root, configFile: path.join(root, "vite.config.ts"), logLevel: "silent" },
		"build",
	);
	expect(JSON.parse(config.define?.__TAURI_PLATFORM__ ?? "null")).toBe(
		resolveTauriBuildPlatform(process.env, process.platform),
	);
	expect(JSON.parse(config.define?.__TAURI_PLATFORM__ ?? "null")).not.toBe("");
});

test("direct Windows Vite build registers the desktop runtime descriptor used by the native catalog", async () => {
	const target = resolveTauriBuildPlatform({}, "win32");
	expect(target).toBe("windows");
	const factories = createRuntimeProviderFactories("windows");
	const host = createWorkerProviderHost(factories, "windows");
	host.openSession("native-open");
	const descriptor = {
		providerId: "org.rimecut.web-gpu",
		capability: "runtime.gpu.device/v1",
		capabilityVersion: "v1",
		priority: "fallback" as const,
		platforms: [target as "windows"],
		compatibility: { gpuBinding: "web" },
	};
	expect(
		(
			await host.handle({
				requestId: "open",
				sessionId: "native-open",
				leaseId: "gpu",
				descriptor,
				operation: "acquire",
			})
		).error,
	).toBeUndefined();
	await host.close();
});

test("explicit cross compilation targets override the build machine", () => {
	expect(
		resolveTauriBuildPlatform({ TAURI_ENV_PLATFORM: "ios" }, "darwin"),
	).toBe("ios");
	expect(
		resolveTauriBuildPlatform({ TAURI_ENV_PLATFORM: "android" }, "win32"),
	).toBe("android");
	expect(
		resolveTauriBuildPlatform({ TAURI_ENV_PLATFORM: "darwin" }, "linux"),
	).toBe("darwin");
	expect(resolveTauriBuildPlatform({ TAURI_ENV_PLATFORM: "" }, "win32")).toBe(
		"windows",
	);
	expect(() =>
		resolveTauriBuildPlatform({ TAURI_ENV_PLATFORM: "unknown" }, "win32"),
	).toThrow();
});
