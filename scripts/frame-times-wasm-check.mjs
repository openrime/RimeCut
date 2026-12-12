import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

// Generate nodejs glue from the SAME core artifact (not a substitute codec crate):
// wasm-bindgen .cargo-targets/issue-54/wasm32-unknown-unknown/release/rimecut_wasm.wasm --target nodejs --out-dir .stage/frame-times-node
const require = createRequire(import.meta.url);
const wasm = require("../.stage/frame-times-node/rimecut_wasm.js");

test("real core WASM preserves typed-array special f64 and legacy bytes", () => {
	const times = new Float64Array([-0, 1.5, NaN, Infinity, -Infinity]);
	const encoded = JSON.parse(wasm.encodeVideoFrameTimesJson(times));
	const decoded = wasm.decodeVideoFrameTimes(
		encoded.encoding,
		encoded.count,
		encoded.data,
	);
	assert.ok(decoded instanceof Float64Array);
	times.forEach((value, i) => {
		assert.ok(Object.is(value, decoded[i]));
	});
	const legacy = wasm.copyVideoFrameTimes(times);
	times.forEach((value, i) => {
		assert.ok(Object.is(value, legacy[i]));
	});
	assert.equal(
		JSON.parse(
			wasm.encodeVideoFrameTimesJson(new Float64Array([-10, 0, 0, 33333, 12])),
		).data,
		"ExQA6ogE0YgE",
	);
	assert.throws(() => wasm.decodeVideoFrameTimes("delta-varint-us-v1", -1, ""));
	assert.throws(() =>
		wasm.decodeVideoFrameTimes("delta-varint-us-v1", 1, "gA=="),
	);
});
