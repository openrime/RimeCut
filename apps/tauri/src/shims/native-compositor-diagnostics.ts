export interface NativeTextureSnapshotEntry {
	textureKey: string;
	publicationState: "present-at-sample";
	width: number;
	height: number;
}

export interface NativeTextureSnapshot {
	requestId: string;
	epoch: number;
	runtimeAvailable: boolean;
	sampledAtMs: number;
	limit: 128;
	possiblyTruncated: boolean;
	entries: NativeTextureSnapshotEntry[];
}

export function decodeNativeTextureSnapshot(
	value: unknown,
	expectedRequestId: string,
): NativeTextureSnapshot {
	if (!value || typeof value !== "object")
		throw new Error("Invalid texture snapshot");
	const snapshot = value as Record<string, unknown>;
	if (
		snapshot.requestId !== expectedRequestId ||
		!Number.isSafeInteger(snapshot.epoch) ||
		typeof snapshot.runtimeAvailable !== "boolean" ||
		!Number.isSafeInteger(snapshot.sampledAtMs) ||
		snapshot.limit !== 128 ||
		typeof snapshot.possiblyTruncated !== "boolean" ||
		!Array.isArray(snapshot.entries) ||
		snapshot.entries.length > 128
	)
		throw new Error("Invalid texture snapshot");
	const entries = snapshot.entries.map((value) => {
		if (!value || typeof value !== "object")
			throw new Error("Invalid texture snapshot entry");
		const entry = value as Record<string, unknown>;
		if (
			typeof entry.textureKey !== "string" ||
			!/^[a-f0-9]{64}$/.test(entry.textureKey) ||
			entry.publicationState !== "present-at-sample" ||
			!Number.isSafeInteger(entry.width) ||
			!Number.isSafeInteger(entry.height) ||
			Number(entry.width) <= 0 ||
			Number(entry.height) <= 0
		)
			throw new Error("Invalid texture snapshot entry");
		return {
			textureKey: entry.textureKey,
			publicationState: "present-at-sample" as const,
			width: Number(entry.width),
			height: Number(entry.height),
		};
	});
	return {
		requestId: expectedRequestId,
		epoch: Number(snapshot.epoch),
		runtimeAvailable: snapshot.runtimeAvailable,
		sampledAtMs: Number(snapshot.sampledAtMs),
		limit: 128,
		possiblyTruncated: snapshot.possiblyTruncated,
		entries,
	};
}
