interface ReadbackFixture {
	id: string;
	frameIndex: number;
	width?: number;
	height?: number;
	bytes: number[];
}

export function readbackPacket(entries: ReadbackFixture[]): ArrayBuffer {
	let offset = 0;
	const metadata = entries.map(({ bytes, ...entry }) => {
		const record = { ...entry, offset, length: bytes.length };
		offset += bytes.length;
		return record;
	});
	const encodedMetadata = new TextEncoder().encode(JSON.stringify(metadata));
	const packet = new ArrayBuffer(8 + encodedMetadata.length + offset);
	const bytes = new Uint8Array(packet);
	bytes.set([82, 67, 82, 49]);
	new DataView(packet).setUint32(4, encodedMetadata.length, true);
	bytes.set(encodedMetadata, 8);
	let payloadOffset = 8 + encodedMetadata.length;
	for (const entry of entries) {
		bytes.set(entry.bytes, payloadOffset);
		payloadOffset += entry.bytes.length;
	}
	return packet;
}
