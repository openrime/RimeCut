export const RECORDING_SOURCE_PREFIX = "recording://";

export function isRecordingSource(path: string): boolean {
	return path.startsWith(RECORDING_SOURCE_PREFIX);
}
