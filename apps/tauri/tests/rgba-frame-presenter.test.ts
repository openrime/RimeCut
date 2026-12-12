import { expect, mock, test } from "bun:test";
import { createRgbaFramePresenter } from "@/services/renderer/rgba-frame-presenter";

test("WebGL presenter allocates texture storage once and updates pixels in place", () => {
	const calls: string[] = [];
	const gl = fakeWebGl(calls);
	const canvas = {
		width: 0,
		height: 0,
		getContext: mock(() => gl),
	} as unknown as HTMLCanvasElement;
	const presenter = createRgbaFramePresenter(canvas);
	const frame = {
		width: 2,
		height: 1,
		pixels: new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255]),
	};

	presenter.present(frame);
	presenter.present(frame);

	expect(calls.filter((call) => call === "texImage2D")).toHaveLength(1);
	expect(calls.filter((call) => call === "texSubImage2D")).toHaveLength(2);
	expect(calls.filter((call) => call === "drawArrays")).toHaveLength(2);
	expect(canvas.width).toBe(2);
	expect(canvas.height).toBe(1);
});

test("falls back to Canvas2D when WebGL2 is unavailable", () => {
	const imageData = {
		data: new Uint8ClampedArray(4),
	} as ImageData;
	const putImageData = mock(() => undefined);
	const context = {
		createImageData: mock(() => imageData),
		putImageData,
	};
	const canvas = {
		width: 0,
		height: 0,
		getContext: mock((kind: string) => (kind === "2d" ? context : null)),
	} as unknown as HTMLCanvasElement;
	const presenter = createRgbaFramePresenter(canvas);

	presenter.present({
		width: 1,
		height: 1,
		pixels: new Uint8Array([9, 8, 7, 255]),
	});

	expect([...imageData.data]).toEqual([9, 8, 7, 255]);
	expect(putImageData).toHaveBeenCalledTimes(1);
});

function fakeWebGl(calls: string[]): WebGL2RenderingContext {
	const target = {
		VERTEX_SHADER: 1,
		FRAGMENT_SHADER: 2,
		COMPILE_STATUS: 3,
		LINK_STATUS: 4,
		ARRAY_BUFFER: 5,
		STATIC_DRAW: 6,
		FLOAT: 7,
		TEXTURE0: 8,
		TEXTURE_2D: 9,
		TEXTURE_MIN_FILTER: 10,
		TEXTURE_MAG_FILTER: 11,
		TEXTURE_WRAP_S: 12,
		TEXTURE_WRAP_T: 13,
		LINEAR: 14,
		CLAMP_TO_EDGE: 15,
		UNPACK_ALIGNMENT: 16,
		UNPACK_FLIP_Y_WEBGL: 17,
		UNPACK_PREMULTIPLY_ALPHA_WEBGL: 18,
		RGBA8: 19,
		RGBA: 20,
		UNSIGNED_BYTE: 21,
		TRIANGLE_STRIP: 22,
		createShader: () => ({}),
		shaderSource: () => undefined,
		compileShader: () => undefined,
		getShaderParameter: () => true,
		deleteShader: () => undefined,
		createProgram: () => ({}),
		attachShader: () => undefined,
		linkProgram: () => undefined,
		getProgramParameter: () => true,
		deleteProgram: () => undefined,
		createTexture: () => ({}),
		createBuffer: () => ({}),
		getUniformLocation: () => ({}),
		useProgram: () => undefined,
		bindBuffer: () => undefined,
		bufferData: () => undefined,
		getAttribLocation: () => 0,
		enableVertexAttribArray: () => undefined,
		vertexAttribPointer: () => undefined,
		activeTexture: () => undefined,
		bindTexture: () => undefined,
		uniform1i: () => undefined,
		texParameteri: () => undefined,
		pixelStorei: () => undefined,
		viewport: () => undefined,
		texImage2D: () => calls.push("texImage2D"),
		texSubImage2D: () => calls.push("texSubImage2D"),
		drawArrays: () => calls.push("drawArrays"),
		deleteTexture: () => undefined,
		deleteBuffer: () => undefined,
	};
	return target as unknown as WebGL2RenderingContext;
}
