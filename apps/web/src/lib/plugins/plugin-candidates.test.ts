import { expect, test } from "bun:test";
import { PLUGIN_CANDIDATES } from "./plugin-candidates";

test("public panorama provider loads before its framework consumer", () => {
	const ids = PLUGIN_CANDIDATES.map((candidate) => candidate.manifest.id);
	const providerIndex = ids.indexOf("org.rimecut.panorama-direct");
	const frameworkIndex = ids.indexOf("panorama");

	expect(providerIndex).toBeGreaterThanOrEqual(0);
	expect(frameworkIndex).toBeGreaterThan(providerIndex);
	expect(
		PLUGIN_CANDIDATES[frameworkIndex]?.manifest.requiresCapabilities,
	).toContain("compute.panorama.stitch/v1");
});

test("public YOLO WASM provider loads before the tracking framework", () => {
	const ids = PLUGIN_CANDIDATES.map((candidate) => candidate.manifest.id);
	const providerIndex = ids.indexOf("org.rimecut.tracking-yolov8n");
	const frameworkIndex = ids.indexOf("tracking");

	expect(providerIndex).toBeGreaterThanOrEqual(0);
	expect(frameworkIndex).toBeGreaterThan(providerIndex);
});

test("public gyro framework resolves its declared WASM artifact", () => {
	const candidate = PLUGIN_CANDIDATES.find(
		(entry) => entry.manifest.id === "gyro-stabilizer",
	);
	if (!candidate) throw new Error("gyro-stabilizer candidate missing");

	expect(candidate.resolveAsset).toBeFunction();
	expect(candidate.resolveAsset?.("dist/gyro_stabilizer_bg.wasm")).toEndWith(
		"/gyro_stabilizer_bg.wasm",
	);
});

test("public panorama framework resolves its declared WASM artifact", () => {
	const candidate = PLUGIN_CANDIDATES.find(
		(entry) => entry.manifest.id === "panorama",
	);
	if (!candidate) throw new Error("panorama candidate missing");

	expect(candidate.resolveAsset).toBeFunction();
	expect(candidate.resolveAsset?.("dist/panorama_audio_bg.wasm")).toEndWith(
		"/panorama_audio_bg.wasm",
	);
});

test("public YOLO candidate registers its canonical module identity", async () => {
	const canonical = "org.rimecut.tracking-yolov8n";
	const candidate = PLUGIN_CANDIDATES.find(
		(entry) => entry.manifest.id === canonical,
	);
	if (!candidate) throw new Error(`candidate ${canonical} missing`);

	const featureModule = await candidate.load();
	expect(featureModule.id).toBe(canonical);
	const providers = featureModule.getProviders?.() ?? [];
	for (const provider of providers) {
		expect(provider.providerId).toBe(canonical);
	}
});

test("public tracking framework resolves its declared WASM artifact", () => {
	const candidate = PLUGIN_CANDIDATES.find(
		(entry) => entry.manifest.id === "tracking",
	);
	if (!candidate) throw new Error("tracking candidate missing");

	expect(candidate.resolveAsset).toBeFunction();
	expect(candidate.resolveAsset?.("dist/rimeflow_tracking_bg.wasm")).toEndWith(
		"/rimeflow_tracking_bg.wasm",
	);
});
