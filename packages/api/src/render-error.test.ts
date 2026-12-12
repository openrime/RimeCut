import { expect, test } from "bun:test";
import { normalizeRenderError, RenderFailure } from "./render-error";

test("classification uses code, never message or missing-texture retry guesses", () => {
	for (const message of ["Texture is absent", "任意翻译"]) {
		const error = normalizeRenderError({
			code: "missing-texture",
			message,
			textureId: "opaque",
			epoch: 12,
			requestId: "r1",
		});
		expect(error.code).toBe("missing-texture");
		expect(error.retryable).toBe(false);
		expect(error.textureId).toBe("opaque");
		expect(error.epoch).toBe(12);
		expect(error.requestId).toBe("r1");
	}
});

test("unknown codes and legacy strings remain explicit unknown failures", () => {
	for (const input of [
		"Texture 'x' is not available",
		new Error("legacy"),
		{ code: "future-code", message: "future" },
		null,
	]) {
		const error = normalizeRenderError(input);
		expect(error.code).toBe("unknown");
		expect(error.retryable).toBe(false);
	}
});

test("Error wrapper keeps structured fields and readable legacy string consumers", () => {
	const error = new RenderFailure({
		code: "missing-texture",
		message: "Source missing",
		textureId: "source",
	});
	expect(error).toBeInstanceOf(Error);
	expect(String(error)).toContain("Source missing");
	expect(normalizeRenderError(error).code).toBe("missing-texture");
	expect(normalizeRenderError("legacy useful text").message).toBe(
		"legacy useful text",
	);
});

test("malformed and unbounded context is not forwarded", () => {
	const error = normalizeRenderError({
		code: "missing-texture",
		message: "x",
		textureId: "x".repeat(5000),
		epoch: -1,
		requestId: {},
		secret: "private",
	});
	expect(error.textureId).toBeUndefined();
	expect(error.epoch).toBeUndefined();
	expect(error.requestId).toBeUndefined();
	expect("secret" in error).toBe(false);
});
