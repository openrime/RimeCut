/** Native-only manifests may be bundled, but cannot activate in a browser. */
export function createNativeHostFeature({
	id,
}: {
	readonly id: string;
}): never {
	throw new Error(`Native feature requires a native host: ${id}`);
}

export async function invokeNativeBinary(
	_pluginId: string,
	_command: string,
	_payload: Uint8Array,
): Promise<Uint8Array> {
	throw new Error("Native binary invoke is unavailable in web");
}

export async function invokeNative(
	_pluginId: string,
	_command: string,
	_payload?: unknown,
): Promise<unknown> {
	throw new Error("Native invoke is unavailable in web");
}
