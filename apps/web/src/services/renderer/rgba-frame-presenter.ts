export type RgbaFrame = Readonly<{
	width: number;
	height: number;
	pixels: Uint8Array | Uint8ClampedArray;
}>;

export interface RgbaFramePresenter {
	readonly canvas: HTMLCanvasElement;
	present(frame: RgbaFrame): void;
	dispose(): void;
}

export function createRgbaFramePresenter(
	canvas: HTMLCanvasElement,
): RgbaFramePresenter {
	return createWebGlPresenter(canvas) ?? createCanvas2dPresenter(canvas);
}

function createWebGlPresenter(
	canvas: HTMLCanvasElement,
): RgbaFramePresenter | null {
	let gl: WebGL2RenderingContext | null;
	try {
		gl = canvas.getContext("webgl2", {
			alpha: true,
			antialias: false,
			depth: false,
			preserveDrawingBuffer: true,
			premultipliedAlpha: true,
			stencil: false,
		});
	} catch {
		return null;
	}
	if (!gl) return null;

	try {
		const program = createProgram(gl);
		const texture = gl.createTexture();
		const vertexBuffer = gl.createBuffer();
		const sampler = gl.getUniformLocation(program, "u_frame");
		if (!texture || !vertexBuffer || !sampler) {
			if (texture) gl.deleteTexture(texture);
			if (vertexBuffer) gl.deleteBuffer(vertexBuffer);
			gl.deleteProgram(program);
			return null;
		}

		// biome-ignore lint/correctness/useHookAtTopLevel: WebGL API method, not a React hook.
		gl.useProgram(program);
		gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
		gl.bufferData(
			gl.ARRAY_BUFFER,
			new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
			gl.STATIC_DRAW,
		);
		const position = gl.getAttribLocation(program, "a_position");
		if (position < 0) {
			gl.deleteTexture(texture);
			gl.deleteBuffer(vertexBuffer);
			gl.deleteProgram(program);
			return null;
		}
		gl.enableVertexAttribArray(position);
		gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, texture);
		gl.uniform1i(sampler, 0);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
		gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
		gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);

		let textureWidth = 0;
		let textureHeight = 0;
		let disposed = false;
		return {
			canvas,
			present(frame) {
				if (disposed) return;
				validateFrame(frame);
				if (canvas.width !== frame.width) canvas.width = frame.width;
				if (canvas.height !== frame.height) canvas.height = frame.height;
				gl.viewport(0, 0, frame.width, frame.height);
				// biome-ignore lint/correctness/useHookAtTopLevel: WebGL API method, not a React hook.
				gl.useProgram(program);
				gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
				gl.activeTexture(gl.TEXTURE0);
				gl.bindTexture(gl.TEXTURE_2D, texture);
				if (textureWidth !== frame.width || textureHeight !== frame.height) {
					gl.texImage2D(
						gl.TEXTURE_2D,
						0,
						gl.RGBA8,
						frame.width,
						frame.height,
						0,
						gl.RGBA,
						gl.UNSIGNED_BYTE,
						null,
					);
					textureWidth = frame.width;
					textureHeight = frame.height;
				}
				gl.texSubImage2D(
					gl.TEXTURE_2D,
					0,
					0,
					0,
					frame.width,
					frame.height,
					gl.RGBA,
					gl.UNSIGNED_BYTE,
					frame.pixels,
				);
				gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
			},
			dispose() {
				if (disposed) return;
				disposed = true;
				gl.deleteTexture(texture);
				gl.deleteBuffer(vertexBuffer);
				gl.deleteProgram(program);
			},
		};
	} catch {
		return null;
	}
}

function createCanvas2dPresenter(
	canvas: HTMLCanvasElement,
): RgbaFramePresenter {
	const context = canvas.getContext("2d");
	if (!context) throw new Error("RGBA presenter requires a canvas context");
	let disposed = false;
	return {
		canvas,
		present(frame) {
			if (disposed) return;
			validateFrame(frame);
			if (canvas.width !== frame.width) canvas.width = frame.width;
			if (canvas.height !== frame.height) canvas.height = frame.height;
			const image = context.createImageData(frame.width, frame.height);
			image.data.set(frame.pixels);
			context.putImageData(image, 0, 0);
		},
		dispose() {
			disposed = true;
		},
	};
}

function validateFrame(frame: RgbaFrame): void {
	if (
		!Number.isSafeInteger(frame.width) ||
		!Number.isSafeInteger(frame.height) ||
		frame.width <= 0 ||
		frame.height <= 0 ||
		frame.pixels.byteLength !== frame.width * frame.height * 4
	) {
		throw new Error("Invalid RGBA frame");
	}
}

const VERTEX_SHADER = `#version 300 es
in vec2 a_position;
out vec2 v_uv;
void main() {
  v_uv = vec2((a_position.x + 1.0) * 0.5, (1.0 - a_position.y) * 0.5);
  gl_Position = vec4(a_position, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision mediump float;
uniform sampler2D u_frame;
in vec2 v_uv;
out vec4 out_color;
void main() {
  out_color = texture(u_frame, v_uv);
}`;

function createProgram(gl: WebGL2RenderingContext): WebGLProgram {
	const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
	const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
	const program = gl.createProgram();
	if (!program) throw new Error("Unable to allocate RGBA presenter program");
	gl.attachShader(program, vertex);
	gl.attachShader(program, fragment);
	gl.linkProgram(program);
	gl.deleteShader(vertex);
	gl.deleteShader(fragment);
	if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
		gl.deleteProgram(program);
		throw new Error("Unable to link RGBA presenter program");
	}
	return program;
}

function compileShader(
	gl: WebGL2RenderingContext,
	type: number,
	source: string,
): WebGLShader {
	const shader = gl.createShader(type);
	if (!shader) throw new Error("Unable to allocate RGBA presenter shader");
	gl.shaderSource(shader, source);
	gl.compileShader(shader);
	if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
		gl.deleteShader(shader);
		throw new Error("Unable to compile RGBA presenter shader");
	}
	return shader;
}
