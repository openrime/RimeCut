import type {
	DirectNetworkDownloadInput,
	NetworkRemoteEntry,
	NetworkSourceSummary,
	SaveNetworkSourceInput,
} from "./network-source-utils";

export type {
	DirectNetworkDownloadInput,
	NetworkRemoteEntry,
	NetworkSourceProtocol,
	NetworkSourceSummary,
	SaveNetworkSourceInput,
} from "./network-source-utils";

function unsupportedOnWeb(): never {
	throw new Error(
		"Network media sources (FTP/HTTP/WebDAV) are only supported in the Tauri desktop app",
	);
}

export function isNetworkSourceSupported(): boolean {
	return false;
}

export async function listNetworkSourceConfigs(): Promise<
	NetworkSourceSummary[]
> {
	return [];
}

export async function saveNetworkSourceConfig(
	_input: SaveNetworkSourceInput,
): Promise<NetworkSourceSummary> {
	return unsupportedOnWeb();
}

export async function removeNetworkSourceConfig(
	_sourceId: string,
): Promise<void> {
	return unsupportedOnWeb();
}

export async function testNetworkSourceConnection(
	_input: SaveNetworkSourceInput,
): Promise<NetworkRemoteEntry[]> {
	return unsupportedOnWeb();
}

export async function listNetworkSourceDirectory(_args: {
	sourceId: string;
	remotePath?: string;
}): Promise<NetworkRemoteEntry[]> {
	return unsupportedOnWeb();
}

export async function downloadNetworkSourceFile(_args: {
	sourceId: string;
	remotePath: string;
}): Promise<string> {
	return unsupportedOnWeb();
}

export async function downloadDirectNetworkFile(
	_input: DirectNetworkDownloadInput,
): Promise<string> {
	return unsupportedOnWeb();
}
