import { describe, expect, test } from "bun:test";
import {
	downloadDirectNetworkFile,
	downloadNetworkSourceFile,
	isNetworkSourceSupported,
	listNetworkSourceConfigs,
	listNetworkSourceDirectory,
	removeNetworkSourceConfig,
	saveNetworkSourceConfig,
} from "@/lib/media/network-source";
import {
	defaultPortForNetworkProtocol,
	filterSupportedNetworkEntries,
	formatNetworkSourceLabel,
	inferNetworkFileMediaType,
	normalizeNetworkRemotePath,
	parseNetworkSourceUrl,
} from "@/lib/media/network-source-utils";

describe("Web network-source baseline and URL utilities", () => {
	test("keeps Web network source disabled without exposing remote actions", async () => {
		expect(isNetworkSourceSupported()).toBe(false);
		expect(await listNetworkSourceConfigs()).toEqual([]);
		await expect(
			saveNetworkSourceConfig({
				name: "NAS",
				protocol: "webdav",
				host: "192.168.1.10",
				useTls: false,
				basePath: "/dav",
				username: "",
			}),
		).rejects.toThrow("Tauri");
		await expect(removeNetworkSourceConfig("id")).rejects.toThrow("Tauri");
		await expect(
			listNetworkSourceDirectory({ sourceId: "id" }),
		).rejects.toThrow("Tauri");
		await expect(
			downloadNetworkSourceFile({ sourceId: "id", remotePath: "/a.mp4" }),
		).rejects.toThrow("Tauri");
		await expect(
			downloadDirectNetworkFile({
				protocol: "http",
				host: "example.com",
				useTls: true,
				remotePath: "/a.mp4",
				username: "",
			}),
		).rejects.toThrow("Tauri");
	});

	test("parses FTP, HTTP/HTTPS, and WebDAV URLs with default ports and credentials", () => {
		expect(
			parseNetworkSourceUrl("ftp://editor:s3cr3t@192.168.1.20/Footage/2026/"),
		).toEqual({
			protocol: "ftp",
			host: "192.168.1.20",
			port: 21,
			useTls: false,
			remotePath: "/Footage/2026/",
			username: "editor",
			password: "s3cr3t",
		});

		expect(
			parseNetworkSourceUrl(
				"https://nas.example.com:5244/dav/%E8%A7%86%E9%A2%91",
				"webdav",
			),
		).toEqual({
			protocol: "webdav",
			host: "nas.example.com",
			port: 5244,
			useTls: true,
			remotePath: "/dav/视频",
		});

		expect(parseNetworkSourceUrl("webdav://10.0.0.5/media")).toEqual({
			protocol: "webdav",
			host: "10.0.0.5",
			port: 80,
			useTls: false,
			remotePath: "/media",
		});

		expect(parseNetworkSourceUrl("https://cdn.example.com/clip.mp4")).toEqual({
			protocol: "http",
			host: "cdn.example.com",
			port: 443,
			useTls: true,
			remotePath: "/clip.mp4",
		});
	});

	test("rejects streaming protocols, streaming manifests, and parent path traversal", () => {
		expect(() => parseNetworkSourceUrl("rtsp://192.168.1.10:554/live")).toThrow(
			"Streaming protocol",
		);
		expect(() =>
			parseNetworkSourceUrl("rtmp://live.example.com/app/stream"),
		).toThrow("Streaming protocol");
		expect(() =>
			parseNetworkSourceUrl("https://example.com/live/index.m3u8"),
		).toThrow("Streaming playlists");
		expect(() =>
			parseNetworkSourceUrl("http://example.com/manifest.mpd"),
		).toThrow("Streaming playlists");
		expect(() => normalizeNetworkRemotePath("/videos/../etc/passwd")).toThrow(
			"..",
		);
	});

	test("filters remote listings to directories and supported static media files", () => {
		expect(defaultPortForNetworkProtocol("ftp", false)).toBe(21);
		expect(defaultPortForNetworkProtocol("webdav", true)).toBe(443);
		expect(
			formatNetworkSourceLabel({
				protocol: "webdav",
				host: "192.168.1.50",
				port: 5005,
				useTls: false,
				basePath: "/dav",
			}),
		).toBe("webdav://192.168.1.50:5005/dav");

		expect(inferNetworkFileMediaType("DJI_0001.MP4")).toBe("video");
		expect(inferNetworkFileMediaType("track.flac")).toBe("audio");
		expect(inferNetworkFileMediaType("frame.webp")).toBe("image");
		expect(inferNetworkFileMediaType("live.m3u8")).toBeNull();
		expect(inferNetworkFileMediaType("readme.txt")).toBeNull();

		const filtered = filterSupportedNetworkEntries([
			{ name: "Subdir", remotePath: "/dav/Subdir", isDir: true },
			{ name: "clip.mov", remotePath: "/dav/clip.mov", isDir: false, size: 10 },
			{ name: "index.m3u8", remotePath: "/dav/index.m3u8", isDir: false },
			{ name: ".DS_Store", remotePath: "/dav/.DS_Store", isDir: false },
		]);
		expect(filtered.map((item) => item.name)).toEqual(["Subdir", "clip.mov"]);
	});
});
