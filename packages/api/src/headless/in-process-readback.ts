import type {
	ReadbackProviderCapabilities,
	ReadbackRequest,
	SharedFrameBuffer,
} from "./readback";

export class InProcessReadbackProvider {
	readonly capability = "runtime.frame.readback/v1" as const;
	private readonly buffers = new Map<string, Uint8Array>();
	private nextId = 1;

	constructor(private readonly maxBytesPerRequest: number) {}

	capabilities(): ReadbackProviderCapabilities {
		return {
			protocolVersion: 1,
			formats: [
				"rgba8unorm",
				"bgra8unorm",
				"rgba16float",
				"rgba32float",
				"nv12",
				"yuv420p",
				"y8",
			],
			transports: ["in-process-arraybuffer"],
			maxBytesPerRequest: this.maxBytesPerRequest,
		};
	}

	async request(request: ReadbackRequest): Promise<SharedFrameBuffer> {
		const crop = request.crop ?? {
			x: 0,
			y: 0,
			width: request.handle.width,
			height: request.handle.height,
		};
		if (
			crop.width <= 0 ||
			crop.height <= 0 ||
			crop.x + crop.width > request.handle.width ||
			crop.y + crop.height > request.handle.height
		) {
			throw new Error("readback crop is outside the frame");
		}
		const naturalStride = bytesPerPixel(request.format) * crop.width;
		const alignment = Math.max(1, request.rowAlignment ?? 1);
		const strideBytes = Math.ceil(naturalStride / alignment) * alignment;
		const byteLength = strideBytes * crop.height;
		if (byteLength > this.maxBytesPerRequest) {
			throw new Error("readback request exceeds provider byte quota");
		}
		const bufferId = `readback-${this.nextId++}`;
		this.buffers.set(bufferId, new Uint8Array(byteLength));
		return {
			bufferId,
			format: request.format,
			width: crop.width,
			height: crop.height,
			strideBytes,
			byteLength,
			transport: { kind: "in-process-arraybuffer", bufferKey: bufferId },
		};
	}

	map(bufferId: string): Uint8Array {
		const buffer = this.buffers.get(bufferId);
		if (!buffer) throw new Error(`readback buffer not found: ${bufferId}`);
		return buffer;
	}

	release(bufferId: string): void {
		if (!this.buffers.delete(bufferId)) {
			throw new Error(`readback buffer not found: ${bufferId}`);
		}
	}
}

function bytesPerPixel(format: ReadbackRequest["format"]): number {
	switch (format) {
		case "rgba8unorm":
		case "bgra8unorm":
			return 4;
		case "rgba16float":
			return 8;
		case "rgba32float":
			return 16;
		case "nv12":
		case "yuv420p":
		case "y8":
			return 1;
	}
}
