import { expect, test } from "bun:test";
import { coreWasmBindings, WasmCompositor } from "../wasm-compositor";
import type { FrameDescriptor } from "../types";

test("arming GPU scopes refreshes an otherwise cached paused frame", () => {
	let presents = 0;
	const compositor = new WasmCompositor({
		...coreWasmBindings,
		armGpuScopes: () => true,
		renderFrame() {
			presents++;
		},
	});
	// No real surface is needed to verify fingerprint admission.
	Reflect.set(compositor, "canvas", {});
	Reflect.set(compositor, "sessionActive", true);
	const frame: FrameDescriptor = {
		width: 16,
		height: 8,
		time: 0,
		clear: { color: [0, 0, 0, 1] },
		items: [],
	};
	compositor.render(frame);
	compositor.render(frame);
	expect(presents).toBe(1);
	expect(compositor.armGpuScopes(7, "")).toBe(true);
	compositor.render(frame);
	expect(presents).toBe(2);
});
