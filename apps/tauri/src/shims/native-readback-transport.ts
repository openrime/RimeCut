import type { FrameReadback } from "@rimecut/api";

interface ReadbackMetadata {
	id: string;
	frameIndex: number;
	width?: number;
	height?: number;
	offset: number;
	length: number;
}

/** Native RCR1 packet: metadata stays JSON, GPU bytes cross IPC unchanged. */
export function decodeFrameReadbacks(
	response: ArrayBuffer,
): readonly FrameReadback[] {
	const bytes = new Uint8Array(response);
	if (
		bytes.length < 8 ||
		bytes[0] !== 82 ||
		bytes[1] !== 67 ||
		bytes[2] !== 82 ||
		bytes[3] !== 49
	) {
		throw new Error("Invalid native frame-readback packet");
	}
	const length = new DataView(response).getUint32(4, true);
	const payloadOffset = 8 + length;
	if (payloadOffset > bytes.length)
		throw new Error("Truncated native frame-readback metadata");
	const entries: unknown = JSON.parse(
		new TextDecoder().decode(bytes.subarray(8, payloadOffset)),
	);
	if (!Array.isArray(entries))
		throw new Error("Invalid native frame-readback metadata");
	const payloadLength = bytes.length - payloadOffset;
	return entries.map((entry: ReadbackMetadata) => {
		if (
			!entry ||
			typeof entry.id !== "string" ||
			!Number.isSafeInteger(entry.frameIndex) ||
			entry.frameIndex < 0 ||
			!Number.isSafeInteger(entry.offset) ||
			entry.offset < 0 ||
			!Number.isSafeInteger(entry.length) ||
			entry.length < 0 ||
			entry.offset > payloadLength ||
			entry.length > payloadLength - entry.offset ||
			(entry.width !== undefined &&
				(!Number.isSafeInteger(entry.width) || entry.width <= 0)) ||
			(entry.height !== undefined &&
				(!Number.isSafeInteger(entry.height) || entry.height <= 0))
		)
			throw new Error("Invalid native frame-readback span");
		return {
			id: entry.id,
			frameIndex: entry.frameIndex,
			bytes: bytes.subarray(
				payloadOffset + entry.offset,
				payloadOffset + entry.offset + entry.length,
			),
			...(entry.width === undefined ? {} : { width: entry.width }),
			...(entry.height === undefined ? {} : { height: entry.height }),
		};
	});
}
