import type {
	DirectNetworkDownloadInput,
	NetworkRemoteEntry,
	NetworkSourceSummary,
	SaveNetworkSourceInput,
} from "@/lib/media/network-source-utils";
import { invokeCommand } from "../tauri/commands";

export type {
	DirectNetworkDownloadInput,
	NetworkRemoteEntry,
	NetworkSourceProtocol,
	NetworkSourceSummary,
	SaveNetworkSourceInput,
} from "@/lib/media/network-source-utils";

export function isNetworkSourceSupported(): boolean {
	return true;
}

export async function listNetworkSourceConfigs(): Promise<
	NetworkSourceSummary[]
> {
	return invokeCommand<NetworkSourceSummary[]>("network_source_list_configs");
}

export async function saveNetworkSourceConfig(
	input: SaveNetworkSourceInput,
): Promise<NetworkSourceSummary> {
	return invokeCommand<NetworkSourceSummary>("network_source_save_config", {
		input,
	});
}

export async function removeNetworkSourceConfig(
	sourceId: string,
): Promise<void> {
	await invokeCommand<void>("network_source_remove_config", { sourceId });
}

export async function testNetworkSourceConnection(
	input: SaveNetworkSourceInput,
): Promise<NetworkRemoteEntry[]> {
	return invokeCommand<NetworkRemoteEntry[]>("network_source_test_connection", {
		input,
	});
}

export async function listNetworkSourceDirectory({
	sourceId,
	remotePath,
}: {
	sourceId: string;
	remotePath?: string;
}): Promise<NetworkRemoteEntry[]> {
	return invokeCommand<NetworkRemoteEntry[]>("network_source_list_dir", {
		sourceId,
		remotePath: remotePath ?? null,
	});
}

export async function downloadNetworkSourceFile({
	sourceId,
	remotePath,
}: {
	sourceId: string;
	remotePath: string;
}): Promise<string> {
	return invokeCommand<string>("network_source_download_file", {
		sourceId,
		remotePath,
	});
}

export async function downloadDirectNetworkFile(
	input: DirectNetworkDownloadInput,
): Promise<string> {
	return invokeCommand<string>("network_source_download_direct", {
		input,
	});
}
