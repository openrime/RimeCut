import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as commands from "../tauri/commands";
import {
	downloadDirectNetworkFile,
	downloadNetworkSourceFile,
	isNetworkSourceSupported,
	listNetworkSourceConfigs,
	listNetworkSourceDirectory,
	removeNetworkSourceConfig,
	saveNetworkSourceConfig,
	testNetworkSourceConnection,
} from "./native-network-source";

const restores: Array<() => void> = [];

afterEach(() => {
	for (const restore of restores.splice(0).reverse()) restore();
});

describe("native-network-source Tauri shim", () => {
	test("enables network sources on Tauri and dispatches all IPC commands", async () => {
		const calls: Array<{
			command: string;
			payload?: Record<string, unknown>;
		}> = [];
		const spy = spyOn(commands, "invokeCommand").mockImplementation(
			async <T>(command: string, payload?: Record<string, unknown>) => {
				calls.push({ command, payload });
				if (command === "network_source_list_configs") {
					return [] as unknown as T;
				}
				if (command === "network_source_save_config") {
					return {
						id: "netsrc-1",
						name: "NAS",
						protocol: "webdav",
						host: "192.168.1.50",
						port: 5005,
						useTls: false,
						basePath: "/dav",
						username: "editor",
						hasPassword: true,
					} as unknown as T;
				}
				if (
					command === "network_source_test_connection" ||
					command === "network_source_list_dir"
				) {
					return [
						{
							name: "clip.mp4",
							remotePath: "/dav/clip.mp4",
							isDir: false,
							size: 1024,
						},
					] as unknown as T;
				}
				if (
					command === "network_source_download_file" ||
					command === "network_source_download_direct"
				) {
					return "C:/AppData/RimeCut/media/net_1_clip.mp4" as unknown as T;
				}
				return undefined as unknown as T;
			},
		);
		restores.push(() => spy.mockRestore());

		expect(isNetworkSourceSupported()).toBe(true);
		expect(await listNetworkSourceConfigs()).toEqual([]);

		const saved = await saveNetworkSourceConfig({
			name: "NAS",
			protocol: "webdav",
			host: "192.168.1.50",
			port: 5005,
			useTls: false,
			basePath: "/dav",
			username: "editor",
			password: "secret",
		});
		expect(saved.id).toBe("netsrc-1");

		const tested = await testNetworkSourceConnection({
			name: "NAS",
			protocol: "webdav",
			host: "192.168.1.50",
			port: 5005,
			useTls: false,
			basePath: "/dav",
			username: "editor",
		});
		expect(tested).toHaveLength(1);

		const dirEntries = await listNetworkSourceDirectory({
			sourceId: "netsrc-1",
			remotePath: "/dav/sub",
		});
		expect(dirEntries[0]?.name).toBe("clip.mp4");

		const staged = await downloadNetworkSourceFile({
			sourceId: "netsrc-1",
			remotePath: "/dav/clip.mp4",
		});
		expect(staged).toEndWith("net_1_clip.mp4");

		const directStaged = await downloadDirectNetworkFile({
			protocol: "ftp",
			host: "192.168.1.20",
			port: 21,
			useTls: false,
			remotePath: "/videos/clip.mp4",
			username: "anonymous",
		});
		expect(directStaged).toEndWith("net_1_clip.mp4");

		await removeNetworkSourceConfig("netsrc-1");

		expect(calls.map((entry) => entry.command)).toEqual([
			"network_source_list_configs",
			"network_source_save_config",
			"network_source_test_connection",
			"network_source_list_dir",
			"network_source_download_file",
			"network_source_download_direct",
			"network_source_remove_config",
		]);
	});
});
