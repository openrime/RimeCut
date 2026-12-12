import { expect, test } from "bun:test";
import {
	getCompositorFailure,
	guardCompositorBindings,
} from "../guard-bindings";

test("a real WASM trap prevents later uploads, cleanup and reuse of the same instance", () => {
	// (module (func (export "trap") unreachable))
	const wasmModule = new WebAssembly.Module(
		new Uint8Array([
			0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 7, 8, 1, 4,
			116, 114, 97, 112, 0, 0, 10, 5, 1, 3, 0, 0, 11,
		]),
	);
	const instance = new WebAssembly.Instance(wasmModule);
	const trap = instance.exports.trap;
	if (typeof trap !== "function")
		throw new Error("Missing trap fixture export");
	let uploads = 0;
	let releases = 0;
	const bindings = {
		renderFrame: () => Reflect.apply(trap, null, []),
		uploadTexture: () => uploads++,
		releaseCompositor: () => releases++,
	};
	const guarded = guardCompositorBindings(bindings);
	expect(() => guarded.renderFrame()).toThrow(
		"WASM compositor trapped during renderFrame",
	);
	const failure = getCompositorFailure(bindings);
	if (!failure) throw new Error("A trap must invalidate the instance");
	expect(failure?.cause).toBeInstanceOf(WebAssembly.RuntimeError);
	expect(() => guarded.uploadTexture()).toThrow(failure);
	expect(() => guardCompositorBindings(bindings).releaseCompositor()).toThrow(
		failure,
	);
	expect(uploads).toBe(0);
	expect(releases).toBe(0);
	expect(
		guardCompositorBindings({ uploadTexture: () => 42 }).uploadTexture(),
	).toBe(42);
});

test("async traps retain the first cause; ordinary recoverable errors do not poison bindings", async () => {
	const expected = new WebAssembly.RuntimeError("async unreachable");
	const guarded = guardCompositorBindings({
		renderExportFrame: async () => {
			throw expected;
		},
		uploadTexture: () => 1,
	});
	await expect(guarded.renderExportFrame()).rejects.toThrow(
		"async unreachable",
	);
	expect(getCompositorFailure(guarded)?.cause).toBe(expected);
	expect(() => guarded.uploadTexture()).toThrow("renderExportFrame");
	const recoverable = guardCompositorBindings({
		renderFrame: () => {
			throw new Error("missing texture");
		},
		uploadTexture: () => 2,
	});
	expect(() => recoverable.renderFrame()).toThrow("missing texture");
	expect(recoverable.uploadTexture()).toBe(2);
	expect(getCompositorFailure(recoverable)).toBeNull();
});
