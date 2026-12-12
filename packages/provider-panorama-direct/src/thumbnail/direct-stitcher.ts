import {
	BLEND_HALF_WIDTH_RAD,
	DEFAULT_FOV_DEG,
	DIRECT_STITCH_WGSL_SOURCE,
	INPUT_SQUARE_PX,
} from "./direct-stitch-shader";

/**
 * Owns one long-lived `GPUDevice` + one compiled pipeline and stitches
 * two fisheye canvases into a 2:1 equirect `OffscreenCanvas` per call.
 *
 * Lifetime: module-level singleton (shared across all panorama assets in
 * one plugin session); disposed by the host's `ThumbnailStripCache.clearAll`
 * via the optional sampler disposal handler.
 *
 * All work runs on the GPU device that `navigator.gpu.requestAdapter()`
 * hands us — independent of the main compositor. See
 * `docs/rimecut-feature-dev-timeline-thumb-panorama-design.md` §4.1 for
 * why we don't share the compositor's device.
 */
export class DirectStitcher {
	private disposed = false;

	private constructor(
		private readonly device: GPUDevice,
		private readonly pipeline: GPURenderPipeline,
		private readonly bindGroupLayout: GPUBindGroupLayout,
		private readonly sampler: GPUSampler,
		private readonly uniformBuffer: GPUBuffer,
		private readonly frontTexture: GPUTexture,
		private readonly rearTexture: GPUTexture,
		private readonly bindGroup: GPUBindGroup,
		private readonly outputFormat: GPUTextureFormat,
	) {}

	/**
	 * Best-effort constructor. Returns `null` when WebGPU is unavailable,
	 * the adapter probe fails, device creation throws, or the shader
	 * refuses to compile. Callers MUST handle `null` and fall back to a
	 * non-GPU sampler path — this covers `chrome://flags` disabled
	 * WebGPU, corporate no-GPU VMs, driver crashes, and Safari
	 * releases without stable WebGPU.
	 */
	static async tryCreate(): Promise<DirectStitcher | null> {
		if (typeof navigator === "undefined" || !navigator.gpu) return null;

		let adapter: GPUAdapter | null;
		try {
			adapter = await navigator.gpu.requestAdapter();
		} catch {
			return null;
		}
		if (!adapter) return null;

		let device: GPUDevice;
		try {
			device = await adapter.requestDevice();
		} catch {
			return null;
		}

		// Pick a widely supported color-attachment format. The output
		// canvas will be configured with this exact format.
		const outputFormat: GPUTextureFormat = "rgba8unorm";

		let module: GPUShaderModule;
		try {
			module = device.createShaderModule({
				code: DIRECT_STITCH_WGSL_SOURCE,
				label: "panorama-direct-stitch",
			});
		} catch {
			device.destroy();
			return null;
		}

		const bindGroupLayout = device.createBindGroupLayout({
			label: "panorama-direct-stitch-bgl",
			entries: [
				{
					binding: 0,
					visibility: GPUShaderStage.FRAGMENT,
					texture: { sampleType: "float" },
				},
				{
					binding: 1,
					visibility: GPUShaderStage.FRAGMENT,
					sampler: { type: "filtering" },
				},
				{
					binding: 2,
					visibility: GPUShaderStage.FRAGMENT,
					texture: { sampleType: "float" },
				},
				{
					binding: 3,
					visibility: GPUShaderStage.FRAGMENT,
					sampler: { type: "filtering" },
				},
				{
					binding: 4,
					visibility: GPUShaderStage.FRAGMENT,
					buffer: { type: "uniform" },
				},
			],
		});

		const pipelineLayout = device.createPipelineLayout({
			label: "panorama-direct-stitch-pipeline-layout",
			bindGroupLayouts: [bindGroupLayout],
		});

		let pipeline: GPURenderPipeline;
		try {
			pipeline = device.createRenderPipeline({
				label: "panorama-direct-stitch-pipeline",
				layout: pipelineLayout,
				vertex: { module, entryPoint: "vs_main" },
				fragment: {
					module,
					entryPoint: "fs_main",
					targets: [{ format: outputFormat }],
				},
				primitive: { topology: "triangle-list" },
			});
		} catch {
			device.destroy();
			return null;
		}

		const sampler = device.createSampler({
			label: "panorama-direct-stitch-sampler",
			magFilter: "linear",
			minFilter: "linear",
			addressModeU: "clamp-to-edge",
			addressModeV: "clamp-to-edge",
		});

		// Uniform buffer holds (fov_rad, blend_half_width_rad, _pad0, _pad1)
		// = 4 × f32 = 16 bytes. Filled once here at construction because
		// both values are constants; if a future revision needs per-asset
		// FOV, promote this to a writeBuffer inside `stitch()`.
		const uniformBuffer = device.createBuffer({
			label: "panorama-direct-stitch-uniforms",
			size: 16,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
		});
		const uniformData = new Float32Array([
			(DEFAULT_FOV_DEG * Math.PI) / 180,
			BLEND_HALF_WIDTH_RAD,
			0,
			0,
		]);
		device.queue.writeBuffer(uniformBuffer, 0, uniformData);

		const textureDescriptor: GPUTextureDescriptor = {
			label: "panorama-direct-stitch-fisheye",
			size: { width: INPUT_SQUARE_PX, height: INPUT_SQUARE_PX },
			format: "rgba8unorm",
			usage:
				GPUTextureUsage.TEXTURE_BINDING |
				GPUTextureUsage.COPY_DST |
				GPUTextureUsage.RENDER_ATTACHMENT,
		};
		const frontTexture = device.createTexture({
			...textureDescriptor,
			label: "panorama-direct-stitch-front",
		});
		const rearTexture = device.createTexture({
			...textureDescriptor,
			label: "panorama-direct-stitch-rear",
		});

		const bindGroup = device.createBindGroup({
			label: "panorama-direct-stitch-bindgroup",
			layout: bindGroupLayout,
			entries: [
				{ binding: 0, resource: frontTexture.createView() },
				{ binding: 1, resource: sampler },
				{ binding: 2, resource: rearTexture.createView() },
				{ binding: 3, resource: sampler },
				{ binding: 4, resource: { buffer: uniformBuffer } },
			],
		});

		return new DirectStitcher(
			device,
			pipeline,
			bindGroupLayout,
			sampler,
			uniformBuffer,
			frontTexture,
			rearTexture,
			bindGroup,
			outputFormat,
		);
	}

	getOutputFormat(): GPUTextureFormat {
		return this.outputFormat;
	}

	/**
	 * Underlying `GPUDevice`. Exposed because the sampler needs it to
	 * `configure()` its output `OffscreenCanvas`'s WebGPU context, which
	 * lives outside the stitcher's own methods.
	 */
	getDevice(): GPUDevice {
		return this.device;
	}

	/**
	 * Stitch a pair of downsampled fisheye canvases into `outputCanvas`.
	 *
	 * `outputCanvas` MUST be a WebGPU-configured `OffscreenCanvas` sized
	 * `2H × H`. The caller owns the canvas; the stitcher writes into its
	 * current texture. `paint()` at the host side then `drawImage()`s
	 * the canvas into the atlas — `await` guarantees the render is
	 * complete before this returns.
	 */
	async stitch({
		front,
		rear,
		outputContext,
	}: {
		front: OffscreenCanvas;
		rear: OffscreenCanvas;
		outputContext: GPUCanvasContext;
	}): Promise<void> {
		if (this.disposed) {
			throw new Error("[panorama-direct-stitch] stitcher disposed");
		}
		if (front.width !== INPUT_SQUARE_PX || front.height !== INPUT_SQUARE_PX) {
			throw new Error(
				`[panorama-direct-stitch] front canvas must be ${INPUT_SQUARE_PX}²`,
			);
		}
		if (rear.width !== INPUT_SQUARE_PX || rear.height !== INPUT_SQUARE_PX) {
			throw new Error(
				`[panorama-direct-stitch] rear canvas must be ${INPUT_SQUARE_PX}²`,
			);
		}

		// Upload the two fisheye discs. `copyExternalImageToTexture`
		// accepts an OffscreenCanvas directly (WebGPU spec — no ImageBitmap
		// detour). The GPU driver picks the fast path.
		this.device.queue.copyExternalImageToTexture(
			{ source: front, flipY: false },
			{ texture: this.frontTexture },
			{ width: INPUT_SQUARE_PX, height: INPUT_SQUARE_PX },
		);
		this.device.queue.copyExternalImageToTexture(
			{ source: rear, flipY: false },
			{ texture: this.rearTexture },
			{ width: INPUT_SQUARE_PX, height: INPUT_SQUARE_PX },
		);

		// Acquire the output canvas's current backing texture. WebGPU
		// canvases hand out a fresh texture per frame; we bind it as the
		// sole color attachment for this pass.
		const outputTexture = outputContext.getCurrentTexture();
		const encoder = this.device.createCommandEncoder({
			label: "panorama-direct-stitch-encoder",
		});
		const pass = encoder.beginRenderPass({
			colorAttachments: [
				{
					view: outputTexture.createView(),
					clearValue: { r: 0, g: 0, b: 0, a: 1 },
					loadOp: "clear",
					storeOp: "store",
				},
			],
		});
		pass.setPipeline(this.pipeline);
		pass.setBindGroup(0, this.bindGroup);
		pass.draw(3);
		pass.end();
		this.device.queue.submit([encoder.finish()]);

		// Ensure the drawImage() the host is about to run reads a
		// completed frame. Without this the atlas can catch a torn /
		// empty texture on some drivers.
		await this.device.queue.onSubmittedWorkDone();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		try {
			this.device.destroy();
		} catch {
			// destroy() throws on some drivers when the device is already
			// lost; swallow — we're releasing, not diagnosing.
		}
	}
}
