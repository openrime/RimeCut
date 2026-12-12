export async function invokeNativeBinary(
	_pluginId: string,
	_command: string,
	_payload: Uint8Array,
): Promise<Uint8Array> {
	throw new Error("Native binary invoke is unavailable");
}
