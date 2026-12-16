export async function invokeNativeBinary(
	_pluginId: string,
	_command: string,
	_payload: Uint8Array,
): Promise<Uint8Array> {
	throw new Error("Native binary invoke is unavailable");
}

export async function invokeNativeGpuProgram(
	_pluginId: string,
	_operation: string,
	_namespace: string,
	_buffers: readonly string[],
	_surfaceId?: string | null,
): Promise<void> {
	throw new Error("Native GPU program invoke is unavailable");
}
