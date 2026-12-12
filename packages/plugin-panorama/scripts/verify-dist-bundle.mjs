import assert from "node:assert/strict";
import { directPanoramaStitchProvider } from "@rimecut/provider-panorama-direct";
import { __setStitchProviderForTest } from "../dist/index.js";
import { resolvePanoramaViewAdapter } from "../dist/runtime.js";

__setStitchProviderForTest(directPanoramaStitchProvider);
try {
	const erpAsset = {
		width: 3840,
		height: 1920,
		name: "test-dist-equirectangular.mp4",
	};
	const adapter = resolvePanoramaViewAdapter(erpAsset);
	assert.ok(
		adapter,
		"resolvePanoramaViewAdapter returned null from dist/runtime",
	);
	assert.equal(adapter.panDirection, 1);
	assert.deepEqual(adapter.preView, [1, 0, 0, 0, 1, 0, 0, 0, 1]);
	console.log(
		"[dist-bundle-parity] verified dist/index and dist/runtime share active provider state",
	);
} finally {
	__setStitchProviderForTest(null);
}
