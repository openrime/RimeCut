import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The provider worker bundles the tracking plugin's generated WASM JS.
// Turbo must finish that producer before starting the consumer, including
// restoring its WASM outputs when the producer is served from cache.
test("YOLO worker build waits for tracking WASM and caches its outputs", () => {
	const { tasks } = JSON.parse(
		readFileSync(new URL("../turbo.json", import.meta.url), "utf8"),
	);
	assert.ok(
		tasks["@rimecut/provider-tracking-yolov8n#build"].dependsOn.includes(
			"@rimecut/plugin-tracking#build",
		),
	);
	assert.ok(
		tasks["@rimecut/plugin-tracking#build"].outputs.includes("wasm/pkg/**"),
	);
});
