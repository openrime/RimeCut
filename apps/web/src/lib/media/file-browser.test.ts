import { describe, expect, test } from "bun:test";
import {
	buildMediaBrowser,
	deleteMediaBrowserFolders,
	mediaBrowserId,
	moveMediaBrowserEntries,
	renameMediaBrowserFolders,
} from "./file-browser";
import type { MediaOrganization } from "./folders";
import type { MediaAsset } from "./types";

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
});
