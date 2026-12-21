import { describe, expect, spyOn, test } from "bun:test";
import {
	buildMediaBrowser,
	collectAncestorFolderIds,
	deleteMediaBrowserFolders,
	mediaBrowserId,
	moveMediaBrowserEntries,
	networkFolderSourceId,
	parseNetworkFolderSourceId,
	renameMediaBrowserFolders,
} from "./file-browser";
import type { MediaOrganization } from "./folders";
import type {
	NetworkRemoteEntry,
	NetworkSourceSummary,
} from "./network-source-utils";
import type { MediaAsset } from "./types";
import {
	normalizePersistedMediaViewMode,
	useAssetsPanelStore,
} from "@/stores/assets-panel-store";

const organization: MediaOrganization = {
	folders: [
		{ id: "root", name: "Media", parentId: "root" },
		{ id: "travel", name: "Travel", parentId: "root" },
		{ id: "japan", name: "Japan", parentId: "travel" },
		{ id: "empty", name: "Empty", parentId: "root" },
	],
	assetFolderIds: { clip: "travel" },
};

const assets: MediaAsset[] = ["clip", "travel", "legacy"].map((id) => ({
	id,
	name: `${id}.mp4`,
	type: "video",
	size: 256,
	lastModified: 0,
	source: { kind: "file", file: new File([id], `${id}.mp4`) },
	thumbnailUrl: "blob:preview",
}));

function model(currentFolderId = "root") {
	return buildMediaBrowser({
		organization,
		assets,
		currentFolderId,
		rootName: "素材",
	});
}

function entry(kind: "folder" | "asset", id: string) {
	const result = model().entries.get(mediaBrowserId(kind, id));
	if (!result) throw new Error(`Missing fixture: ${kind} ${id}`);
	return result;
}

describe("media file browser adapter", () => {
	test("displays folders and assets together without colliding persisted identities", () => {
		const root = model();
		expect(root.files.map((file) => file.id)).toEqual([
			"folder:travel",
			"folder:empty",
			"asset:travel",
			"asset:legacy",
		]);
		expect(
			root.files.find((file) => file.id === "folder:empty")?.childrenCount,
		).toBe(0);
		expect(root.entries.get("folder:travel")?.sourceId).toBe("travel");
		expect(root.entries.get("asset:travel")?.sourceId).toBe("travel");
		expect(root.folderChain[0]?.name).toBe("素材");
		expect(root.entries.get("asset:clip")?.draggable).toBe(false);
		expect(root.entries.get("asset:clip")?.renamable).toBe(false);
	});

	test("builds the full breadcrumb and lists only the current folder's direct children", () => {
		expect(model("japan").folderChain.map((file) => file.sourceId)).toEqual([
			"root",
			"travel",
			"japan",
		]);
		expect(model("travel").files.map((file) => file.id)).toEqual([
			"folder:japan",
			"asset:clip",
		]);
		expect(model("deleted-folder").currentFolderId).toBe("root");
	});

	test("retains empty folders and excludes temporary assets", () => {
		const result = buildMediaBrowser({
			organization,
			assets: assets.map((asset) => ({ ...asset, ephemeral: true })),
			currentFolderId: "root",
			rootName: "Media",
		});
		expect(result.files.every((file) => file.kind === "folder")).toBe(true);
		expect(result.files).toHaveLength(2);
	});

	test("renames only folders with a nonempty name and protects root and asset identity", () => {
		const renamed = renameMediaBrowserFolders(
			organization,
			[
				entry("folder", "travel"),
				entry("folder", "root"),
				entry("asset", "clip"),
			],
			"  Holiday  ",
		);
		expect(renamed.folders.find((folder) => folder.id === "travel")?.name).toBe(
			"Holiday",
		);
		expect(renamed.folders[0]?.name).toBe("Media");
		expect(renamed.assetFolderIds).toEqual(organization.assetFolderIds);
		expect(assets[0]?.name).toBe("clip.mp4");
		expect(
			renameMediaBrowserFolders(
				organization,
				[entry("folder", "travel")],
				"   ",
			),
		).toBe(organization);
	});

	test("deleting a folder reparents its direct children and assets rather than deleting source media", () => {
		const result = deleteMediaBrowserFolders(organization, [
			entry("folder", "travel"),
			entry("asset", "clip"),
		]);
		expect(
			result.folders.find((folder) => folder.id === "japan")?.parentId,
		).toBe("root");
		expect(result.assetFolderIds.clip).toBe("root");
		expect(assets[0]?.source).toBeDefined();
		expect(
			deleteMediaBrowserFolders(organization, [entry("folder", "root")]),
		).toBe(organization);
	});

	test("moves assets and folders atomically while rejecting a cycle or an absent destination", () => {
		const result = moveMediaBrowserEntries(
			organization,
			[entry("folder", "japan"), entry("asset", "clip")],
			"empty",
		);
		expect(
			result.folders.find((folder) => folder.id === "japan")?.parentId,
		).toBe("empty");
		expect(result.assetFolderIds.clip).toBe("empty");
		expect(organization.assetFolderIds.clip).toBe("travel");
		expect(() =>
			moveMediaBrowserEntries(
				organization,
				[entry("asset", "clip"), entry("folder", "travel")],
				"japan",
			),
		).toThrow("inside itself");
		expect(() =>
			moveMediaBrowserEntries(organization, [entry("folder", "root")], "empty"),
		).toThrow("root");
		expect(() =>
			moveMediaBrowserEntries(
				organization,
				[entry("asset", "clip")],
				"deleted",
			),
		).toThrow("unavailable");
		expect(assets[0]?.source.kind).toBe("file");
	});

	test("folds and unfolds nested directories and files across multiple tree depths", () => {
		const nestedAssets: MediaAsset[] = [
			...assets,
			{
				id: "shibuya",
				name: "shibuya.mp4",
				type: "video",
				size: 512,
				duration: 12,
				lastModified: 0,
				source: { kind: "file", file: new File(["s"], "shibuya.mp4") },
			},
		];
		const nestedOrg: MediaOrganization = {
			...organization,
			assetFolderIds: { clip: "travel", shibuya: "japan" },
		};

		const collapsed = buildMediaBrowser({
			organization: nestedOrg,
			assets: nestedAssets,
			currentFolderId: "root",
			rootName: "Media",
			viewMode: "tree",
			expandedFolderIds: new Set(),
		});
		expect(
			collapsed.files.map((file) => ({
				id: file.id,
				depth: file.depth,
				hasChildren: file.hasChildren,
				expanded: file.expanded,
			})),
		).toEqual([
			{
				id: "folder:empty",
				depth: 0,
				hasChildren: false,
				expanded: false,
			},
			{
				id: "folder:travel",
				depth: 0,
				hasChildren: true,
				expanded: false,
			},
			{
				id: "asset:legacy",
				depth: 0,
				hasChildren: false,
				expanded: undefined,
			},
			{
				id: "asset:travel",
				depth: 0,
				hasChildren: false,
				expanded: undefined,
			},
		]);

		const travelExpanded = buildMediaBrowser({
			organization: nestedOrg,
			assets: nestedAssets,
			currentFolderId: "root",
			rootName: "Media",
			viewMode: "tree",
			expandedFolderIds: new Set(["travel"]),
		});
		expect(
			travelExpanded.files.map((file) => [file.id, file.depth, file.expanded]),
		).toEqual([
			["folder:empty", 0, false],
			["folder:travel", 0, true],
			["folder:japan", 1, false],
			["asset:clip", 1, undefined],
			["asset:legacy", 0, undefined],
			["asset:travel", 0, undefined],
		]);

		const fullyExpanded = buildMediaBrowser({
			organization: nestedOrg,
			assets: nestedAssets,
			currentFolderId: "root",
			rootName: "Media",
			viewMode: "tree",
			expandedFolderIds: new Set(["travel", "japan"]),
		});
		expect(
			fullyExpanded.files.map((file) => [file.id, file.depth, file.expanded]),
		).toEqual([
			["folder:empty", 0, false],
			["folder:travel", 0, true],
			["folder:japan", 1, true],
			["asset:shibuya", 2, undefined],
			["asset:clip", 1, undefined],
			["asset:legacy", 0, undefined],
			["asset:travel", 0, undefined],
		]);

		// Folding an ancestor hides deeper expanded descendants until unfolded again.
		const refoldedAncestor = buildMediaBrowser({
			organization: nestedOrg,
			assets: nestedAssets,
			currentFolderId: "root",
			rootName: "Media",
			viewMode: "tree",
			expandedFolderIds: new Set(["japan"]),
		});
		expect(refoldedAncestor.files.map((file) => file.id)).not.toContain(
			"folder:japan",
		);
		expect(refoldedAncestor.files.map((file) => file.id)).not.toContain(
			"asset:shibuya",
		);
	});

	test("sorts siblings within each directory level without breaking parent-child nesting", () => {
		const sortedDesc = buildMediaBrowser({
			organization,
			assets,
			currentFolderId: "root",
			rootName: "Media",
			viewMode: "tree",
			expandedFolderIds: new Set(["travel"]),
			sortBy: "name",
			sortOrder: "desc",
			foldersFirst: true,
		});
		expect(sortedDesc.files.map((file) => [file.id, file.depth])).toEqual([
			["folder:travel", 0],
			["folder:japan", 1],
			["asset:clip", 1],
			["folder:empty", 0],
			["asset:travel", 0],
			["asset:legacy", 0],
		]);
	});

	test("reveals matching descendants inside folded directories during tree search", () => {
		const searched = buildMediaBrowser({
			organization,
			assets,
			currentFolderId: "root",
			rootName: "Media",
			viewMode: "tree",
			expandedFolderIds: new Set(),
			searchQuery: "clip",
		});
		expect(
			searched.files.map((file) => [
				file.id,
				file.depth,
				file.expanded,
				file.searchText,
			]),
		).toEqual([
			["folder:travel", 0, true, "clip.mp4"],
			["asset:clip", 1, undefined, undefined],
		]);

		const unmatched = buildMediaBrowser({
			organization,
			assets,
			currentFolderId: "root",
			rootName: "Media",
			viewMode: "tree",
			expandedFolderIds: new Set(["travel"]),
			searchQuery: "no-such-asset",
		});
		expect(unmatched.files).toEqual([]);
	});

	test("collects ancestor folders for reveal and normalizes persisted list mode to tree", () => {
		expect(collectAncestorFolderIds(organization, "japan", "root")).toEqual({
			folderIds: ["travel", "japan"],
			withinStopFolder: true,
		});
		expect(collectAncestorFolderIds(organization, "japan", "empty")).toEqual({
			folderIds: ["travel", "japan"],
			withinStopFolder: false,
		});

		expect(normalizePersistedMediaViewMode("list")).toBe("tree");
		expect(normalizePersistedMediaViewMode("tree")).toBe("tree");
		expect(normalizePersistedMediaViewMode("grid")).toBe("grid");
		expect(normalizePersistedMediaViewMode(undefined)).toBe("grid");
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			useAssetsPanelStore.getState().setMediaViewMode("tree");
			expect(useAssetsPanelStore.getState().mediaViewMode).toBe("tree");
			useAssetsPanelStore.getState().setMediaViewMode("grid");
			expect(useAssetsPanelStore.getState().mediaViewMode).toBe("grid");
		} finally {
			warn.mockRestore();
		}
	});

	test("mounts FTP/HTTP/WebDAV network sources in grid and foldable tree views without mutating project folders", () => {
		const netSources: NetworkSourceSummary[] = [
			{
				id: "nas-dav",
				name: "Studio NAS",
				protocol: "webdav",
				host: "192.168.1.50",
				port: 5005,
				useTls: false,
				basePath: "/dav",
				username: "editor",
				hasPassword: true,
			},
		];
		const rootNetFolderId = networkFolderSourceId("nas-dav", "/dav");
		const nestedNetFolderId = networkFolderSourceId("nas-dav", "/dav/Day 1");
		expect(parseNetworkFolderSourceId(nestedNetFolderId)).toEqual({
			networkSourceId: "nas-dav",
			remotePath: "/dav/Day 1",
		});

		// Before initial lazy fetch, network root folder reports hasChildren=true so tree chevron is available.
		const uncachedTree = buildMediaBrowser({
			organization,
			assets,
			currentFolderId: "root",
			rootName: "Media",
			viewMode: "tree",
			expandedFolderIds: new Set(),
			networkSources: netSources,
		});
		const uncachedNetEntry = uncachedTree.files.find(
			(item) => item.kind === "network-folder",
		);
		expect(uncachedNetEntry?.name).toBe("Studio NAS");
		expect(uncachedNetEntry?.hasChildren).toBe(true);
		expect(uncachedNetEntry?.droppable).toBe(false);
		expect(uncachedNetEntry?.renamable).toBe(false);
		expect(uncachedNetEntry?.draggable).toBe(false);

		const netDirs = new Map<string, readonly NetworkRemoteEntry[]>([
			[
				rootNetFolderId,
				[
					{ name: "Day 1", remotePath: "/dav/Day 1", isDir: true },
					{
						name: "broll.mp4",
						remotePath: "/dav/broll.mp4",
						isDir: false,
						size: 4096,
					},
				],
			],
			[
				nestedNetFolderId,
				[
					{
						name: "drone.mov",
						remotePath: "/dav/Day 1/drone.mov",
						isDir: false,
						size: 8192,
					},
				],
			],
		]);

		// Tree view unfolds nested remote folders and files with proper depth indentation.
		const expandedNetTree = buildMediaBrowser({
			organization,
			assets: [],
			currentFolderId: "root",
			rootName: "Media",
			viewMode: "tree",
			expandedFolderIds: new Set([rootNetFolderId, nestedNetFolderId]),
			networkSources: netSources,
			networkDirectories: netDirs,
		});
		expect(
			expandedNetTree.files
				.filter((item) => item.kind.startsWith("network-"))
				.map((item) => [item.name, item.kind, item.depth]),
		).toEqual([
			["Studio NAS", "network-folder", 0],
			["Day 1", "network-folder", 1],
			["drone.mov", "network-file", 2],
			["broll.mp4", "network-file", 1],
		]);

		// Grid view navigates into nested remote folders with complete Media -> NAS -> Day 1 breadcrumbs.
		const nestedGrid = buildMediaBrowser({
			organization,
			assets,
			currentFolderId: nestedNetFolderId,
			rootName: "Media",
			viewMode: "grid",
			networkSources: netSources,
			networkDirectories: netDirs,
		});
		expect(nestedGrid.folderChain.map((item) => item.name)).toEqual([
			"Media",
			"Studio NAS",
			"Day 1",
		]);
		expect(nestedGrid.files.map((item) => item.name)).toEqual(["drone.mov"]);

		// Switching from nested Grid network folder to Tree view collects remote ancestor folders.
		expect(
			collectAncestorFolderIds(
				organization,
				nestedNetFolderId,
				"root",
				netSources,
			),
		).toEqual({
			folderIds: [rootNetFolderId, nestedNetFolderId],
			withinStopFolder: true,
		});

		// Remote entries never mutate project media organization records.
		const remoteEntries = expandedNetTree.files.filter((item) =>
			item.kind.startsWith("network-"),
		);
		expect(moveMediaBrowserEntries(organization, remoteEntries, "empty")).toBe(
			organization,
		);
		expect(
			renameMediaBrowserFolders(organization, remoteEntries, "Mutated"),
		).toBe(organization);
		expect(deleteMediaBrowserFolders(organization, remoteEntries)).toBe(
			organization,
		);
	});
});
