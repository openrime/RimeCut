import { expect, spyOn, test } from "bun:test";
import { compositionSampler } from "@/lib/status-bar/raf-sampler";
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

test("WasmCompositor deduplicates identical frames across monotonic frameIndex changes like NativeCompositor", () => {
	let presents = 0;
	const tickSpy = spyOn(compositionSampler, "tick");
	try {
		const compositor = new WasmCompositor({
			...coreWasmBindings,
			renderFrame() {
				presents++;
			},
		});
		Reflect.set(compositor, "canvas", {});
		Reflect.set(compositor, "sessionActive", true);
		const baseFrame: FrameDescriptor = {
			width: 1920,
			height: 960,
			time: 1.0,
			clear: { color: [0, 0, 0, 1] },
			items: [
				{
					type: "layer",
					textureId: "front",
					transform: {
						centerX: 960,
						centerY: 480,
						width: 1920,
						height: 960,
						rotationDegrees: 0,
						flipX: false,
						flipY: false,
					},
					opacity: 1,
					blendMode: "normal",
					preTransformPasses: [{ shader: "pano-direct", uniforms: {} }],
					effectPassGroups: [],
				},
			],
		};
		expect(compositor.render({ ...baseFrame, frameIndex: 1 })).toBe(true);
		expect(compositor.render({ ...baseFrame, frameIndex: 2 })).toBe(true);
		expect(presents).toBe(1);
		expect(tickSpy).toHaveBeenCalledTimes(1);

		expect(
			compositor.render({ ...baseFrame, time: 1.016, frameIndex: 3 }),
		).toBe(true);
		expect(presents).toBe(2);
		expect(tickSpy).toHaveBeenCalledTimes(2);
	} finally {
		tickSpy.mockRestore();
	}
});
