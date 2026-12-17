import type { FileData } from "chonky2";
import {
	MEDIA_ROOT_FOLDER_ID,
	removeMediaFolder,
	updateMediaFolder,
} from "./folders";
import type { MediaOrganization } from "./folders";
import type { MediaAsset } from "./types";

export interface MediaBrowserEntry extends FileData {
	kind: "folder" | "asset";
	sourceId: string;
}

export function mediaBrowserId(kind: MediaBrowserEntry["kind"], id: string) {
	return `${kind}:${id}`;
}

export function buildMediaBrowser({
	organization,
	assets,
	currentFolderId,
	rootName,
}: {
	organization: MediaOrganization;
	assets: MediaAsset[];
	currentFolderId: string;
	rootName: string;
}) {
	const entries = new Map<string, MediaBrowserEntry>();
	const childCounts = new Map<string, number>();
	const countChild = (folderId: string) =>
		childCounts.set(folderId, (childCounts.get(folderId) ?? 0) + 1);
	for (const folder of organization.folders) {
		if (folder.id !== MEDIA_ROOT_FOLDER_ID) countChild(folder.parentId);
	}
	for (const asset of assets) {
		if (!asset.ephemeral)
			countChild(organization.assetFolderIds[asset.id] ?? MEDIA_ROOT_FOLDER_ID);
	}
	for (const folder of organization.folders) {
		const isRoot = folder.id === MEDIA_ROOT_FOLDER_ID;
		const entry: MediaBrowserEntry = {
			id: mediaBrowserId("folder", folder.id),
			kind: "folder",
			sourceId: folder.id,
			name: isRoot ? rootName : folder.name,
			isDir: true,
			renamable: !isRoot,
			draggable: !isRoot,
			childrenCount: childCounts.get(folder.id) ?? 0,
		};
		entries.set(entry.id, entry);
	}
	for (const asset of assets) {
		if (asset.ephemeral) continue;
		const id = mediaBrowserId("asset", asset.id);
		entries.set(id, {
			id,
			kind: "asset",
			sourceId: asset.id,
			name: asset.name,
			size: asset.size,
			modDate: new Date(asset.lastModified),
			isDir: false,
			renamable: false,
			// The host's native HTML drag carries the timeline media contract.
			draggable: false,
		});
	}
	const folderMap = new Map(
		organization.folders.map((folder) => [folder.id, folder]),
	);
	const currentFolder =
		folderMap.get(currentFolderId) ?? folderMap.get(MEDIA_ROOT_FOLDER_ID);
	const selectedFolderId = currentFolder?.id ?? MEDIA_ROOT_FOLDER_ID;
	const folderChain: MediaBrowserEntry[] = [];
	const visited = new Set<string>();
	let folder = currentFolder;
	while (folder && !visited.has(folder.id)) {
		visited.add(folder.id);
		const entry = entries.get(mediaBrowserId("folder", folder.id));
		if (entry) folderChain.unshift(entry);
		if (folder.id === MEDIA_ROOT_FOLDER_ID) break;
		folder = folderMap.get(folder.parentId);
	}
	const files = [...entries.values()].filter((entry) =>
		entry.kind === "folder"
			? entry.sourceId !== MEDIA_ROOT_FOLDER_ID &&
				folderMap.get(entry.sourceId)?.parentId === selectedFolderId
			: (organization.assetFolderIds[entry.sourceId] ??
					MEDIA_ROOT_FOLDER_ID) === selectedFolderId,
	);
	return { entries, files, folderChain, currentFolderId: selectedFolderId };
}

/** Move organizational records only. Source identities and timeline references are untouched. */
export function moveMediaBrowserEntries(
	organization: MediaOrganization,
	entries: MediaBrowserEntry[],
	destinationId: string,
): MediaOrganization {
	const folders = new Map(
		organization.folders.map((folder) => [folder.id, folder]),
	);
	if (!folders.has(destinationId))
		throw new Error("Destination folder is unavailable");
	for (const entry of entries) {
		if (entry.kind !== "folder") continue;
		if (entry.sourceId === MEDIA_ROOT_FOLDER_ID)
			throw new Error("The Media root cannot be moved");
		const visited = new Set<string>();
		let ancestorId = destinationId;
		while (!visited.has(ancestorId)) {
			if (ancestorId === entry.sourceId)
				throw new Error("A folder cannot be moved inside itself");
			visited.add(ancestorId);
			if (ancestorId === MEDIA_ROOT_FOLDER_ID) break;
			const ancestor = folders.get(ancestorId);
			if (!ancestor) break;
			ancestorId = ancestor.parentId;
		}
	}
	let result = organization;
	const assetFolderIds = { ...organization.assetFolderIds };
	for (const entry of entries) {
		if (entry.kind === "folder") {
			result = updateMediaFolder(result, entry.sourceId, {
				parentId: destinationId,
			});
		} else {
			assetFolderIds[entry.sourceId] = destinationId;
		}
	}
	return { ...result, assetFolderIds };
}

export function deleteMediaBrowserFolders(
	organization: MediaOrganization,
	entries: MediaBrowserEntry[],
) {
	return entries.reduce(
		(result, entry) =>
			entry.kind === "folder"
				? removeMediaFolder(result, entry.sourceId)
				: result,
		organization,
	);
}

export function renameMediaBrowserFolders(
	organization: MediaOrganization,
	entries: MediaBrowserEntry[],
	name: string,
): MediaOrganization {
	const trimmedName = name.trim();
	if (!trimmedName) return organization;
	return entries.reduce(
		(result, entry) =>
			entry.kind === "folder"
				? updateMediaFolder(result, entry.sourceId, { name: trimmedName })
				: result,
		organization,
	);
}
