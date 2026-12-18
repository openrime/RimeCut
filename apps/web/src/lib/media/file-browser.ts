import type { FileData } from "chonky2";
import {
	MEDIA_ROOT_FOLDER_ID,
	removeMediaFolder,
	updateMediaFolder,
} from "./folders";
import type { MediaOrganization } from "./folders";
import type { MediaAsset } from "./types";

export type MediaBrowserViewMode = "grid" | "tree";
export type MediaBrowserSortKey = "name" | "type" | "duration" | "size";
export type MediaBrowserSortOrder = "asc" | "desc";

export interface MediaBrowserEntry extends FileData {
	kind: "folder" | "asset";
	sourceId: string;
	parentFolderId: string;
	depth: number;
	hasChildren: boolean;
	expanded?: boolean;
}

export function mediaBrowserId(kind: MediaBrowserEntry["kind"], id: string) {
	return `${kind}:${id}`;
}

function compareSortValues(
	left: string | number | undefined,
	right: string | number | undefined,
	direction: 1 | -1,
) {
	if (left == null && right == null) return 0;
	if (left == null) return 1;
	if (right == null) return -1;
	if (typeof left !== typeof right) {
		return (typeof left < typeof right ? -1 : 1) * direction;
	}
	if (left < right) return -direction;
	if (left > right) return direction;
	return 0;
}

export function collectAncestorFolderIds(
	organization: MediaOrganization,
	folderId: string,
	stopAtFolderId = MEDIA_ROOT_FOLDER_ID,
): { folderIds: string[]; withinStopFolder: boolean } {
	const folderMap = new Map(
		organization.folders.map((folder) => [folder.id, folder]),
	);
	if (folderId === stopAtFolderId) {
		return { folderIds: [], withinStopFolder: true };
	}
	const folderIds: string[] = [];
	const visited = new Set<string>();
	let current = folderMap.get(folderId);
	while (current && !visited.has(current.id)) {
		visited.add(current.id);
		if (current.id === stopAtFolderId) {
			return { folderIds, withinStopFolder: true };
		}
		if (current.id === MEDIA_ROOT_FOLDER_ID) break;
		folderIds.unshift(current.id);
		current = folderMap.get(current.parentId);
	}
	return {
		folderIds,
		withinStopFolder: stopAtFolderId === MEDIA_ROOT_FOLDER_ID,
	};
}

export function buildMediaBrowser({
	organization,
	assets,
	currentFolderId,
	rootName,
	viewMode = "grid",
	expandedFolderIds,
	sortBy,
	sortOrder = "asc",
	foldersFirst = true,
	searchQuery = "",
}: {
	organization: MediaOrganization;
	assets: MediaAsset[];
	currentFolderId: string;
	rootName: string;
	viewMode?: MediaBrowserViewMode;
	expandedFolderIds?: ReadonlySet<string>;
	sortBy?: MediaBrowserSortKey;
	sortOrder?: MediaBrowserSortOrder;
	foldersFirst?: boolean;
	searchQuery?: string;
}) {
	const folderMap = new Map(
		organization.folders.map((folder) => [folder.id, folder]),
	);
	const assetMap = new Map<string, MediaAsset>();
	const entries = new Map<string, MediaBrowserEntry>();
	const childrenByFolder = new Map<string, string[]>();
	const appendChild = (parentId: string, entryId: string) => {
		const list = childrenByFolder.get(parentId);
		if (list) list.push(entryId);
		else childrenByFolder.set(parentId, [entryId]);
	};

	for (const folder of organization.folders) {
		if (folder.id === MEDIA_ROOT_FOLDER_ID) continue;
		const parentFolderId = folderMap.has(folder.parentId)
			? folder.parentId
			: MEDIA_ROOT_FOLDER_ID;
		appendChild(parentFolderId, mediaBrowserId("folder", folder.id));
	}
	for (const asset of assets) {
		if (asset.ephemeral) continue;
		assetMap.set(asset.id, asset);
		const assignedFolderId =
			organization.assetFolderIds[asset.id] ?? MEDIA_ROOT_FOLDER_ID;
		const parentFolderId = folderMap.has(assignedFolderId)
			? assignedFolderId
			: MEDIA_ROOT_FOLDER_ID;
		appendChild(parentFolderId, mediaBrowserId("asset", asset.id));
	}

	for (const folder of organization.folders) {
		const isRoot = folder.id === MEDIA_ROOT_FOLDER_ID;
		const parentFolderId = isRoot
			? MEDIA_ROOT_FOLDER_ID
			: folderMap.has(folder.parentId)
				? folder.parentId
				: MEDIA_ROOT_FOLDER_ID;
		const childrenCount = childrenByFolder.get(folder.id)?.length ?? 0;
		const entry: MediaBrowserEntry = {
			id: mediaBrowserId("folder", folder.id),
			kind: "folder",
			sourceId: folder.id,
			parentFolderId,
			depth: 0,
			hasChildren: childrenCount > 0,
			name: isRoot ? rootName : folder.name,
			isDir: true,
			renamable: !isRoot,
			draggable: !isRoot,
			childrenCount,
		};
		entries.set(entry.id, entry);
	}
	for (const asset of assets) {
		if (asset.ephemeral) continue;
		const assignedFolderId =
			organization.assetFolderIds[asset.id] ?? MEDIA_ROOT_FOLDER_ID;
		const parentFolderId = folderMap.has(assignedFolderId)
			? assignedFolderId
			: MEDIA_ROOT_FOLDER_ID;
		const id = mediaBrowserId("asset", asset.id);
		entries.set(id, {
			id,
			kind: "asset",
			sourceId: asset.id,
			parentFolderId,
			depth: 0,
			hasChildren: false,
			name: asset.name,
			size: asset.size,
			modDate: new Date(asset.lastModified),
			isDir: false,
			renamable: false,
			// The host's native HTML drag carries the timeline media contract.
			draggable: false,
		});
	}

	const currentFolder =
		folderMap.get(currentFolderId) ?? folderMap.get(MEDIA_ROOT_FOLDER_ID);
	const selectedFolderId = currentFolder?.id ?? MEDIA_ROOT_FOLDER_ID;
	const folderChain: MediaBrowserEntry[] = [];
	const visitedChain = new Set<string>();
	let folder = currentFolder;
	while (folder && !visitedChain.has(folder.id)) {
		visitedChain.add(folder.id);
		const entry = entries.get(mediaBrowserId("folder", folder.id));
		if (entry) folderChain.unshift(entry);
		if (folder.id === MEDIA_ROOT_FOLDER_ID) break;
		folder = folderMap.get(folder.parentId);
	}

	const effectiveSortKey = sortBy ?? (viewMode === "tree" ? "name" : undefined);
	const direction: 1 | -1 = sortOrder === "desc" ? -1 : 1;
	const getSortKey = (entry: MediaBrowserEntry) => {
		if (effectiveSortKey === "name") return entry.name.toLowerCase();
		if (effectiveSortKey === "size") return entry.size;
		const asset =
			entry.kind === "asset" ? assetMap.get(entry.sourceId) : undefined;
		return effectiveSortKey === "type"
			? (asset?.type ?? "")
			: (asset?.duration ?? 0);
	};
	const sortSiblings = (items: MediaBrowserEntry[]) => {
		if (!effectiveSortKey) return items;
		return [...items].sort((left, right) => {
			if (foldersFirst && left.kind !== right.kind) {
				return left.kind === "folder" ? -1 : 1;
			}
			const primary = compareSortValues(
				getSortKey(left),
				getSortKey(right),
				direction,
			);
			if (primary !== 0) return primary;
			return compareSortValues(
				left.name.toLowerCase(),
				right.name.toLowerCase(),
				direction,
			);
		});
	};
	const directChildrenOf = (folderId: string) =>
		sortSiblings(
			(childrenByFolder.get(folderId) ?? [])
				.map((id) => entries.get(id))
				.filter((entry): entry is MediaBrowserEntry => Boolean(entry)),
		);

	if (viewMode !== "tree") {
		const files = directChildrenOf(selectedFolderId);
		return { entries, files, folderChain, currentFolderId: selectedFolderId };
	}

	const searchTerms = searchQuery
		.trim()
		.toLocaleLowerCase()
		.split(/\s+/)
		.filter(Boolean);
	const matchesSearch = (name: string) => {
		const lower = name.toLocaleLowerCase();
		return searchTerms.every((term) => lower.includes(term));
	};
	const visitedTree = new Set<string>([selectedFolderId]);

	if (searchTerms.length > 0) {
		const collectMatchingBranch = (
			folderId: string,
			depth: number,
		): { rows: MediaBrowserEntry[]; matchTokens: string[] } => {
			const rows: MediaBrowserEntry[] = [];
			const matchTokens: string[] = [];
			for (const child of directChildrenOf(folderId)) {
				const selfMatches = matchesSearch(child.name);
				if (child.kind === "folder") {
					if (visitedTree.has(child.sourceId)) continue;
					visitedTree.add(child.sourceId);
					const branch = collectMatchingBranch(child.sourceId, depth + 1);
					if (!selfMatches && branch.rows.length === 0) continue;
					const descendantSearchText = branch.matchTokens.join(" ");
					const folderEntry: MediaBrowserEntry = {
						...child,
						depth,
						expanded: branch.rows.length > 0,
						...(descendantSearchText
							? { searchText: descendantSearchText }
							: {}),
					};
					entries.set(folderEntry.id, folderEntry);
					rows.push(folderEntry, ...branch.rows);
					if (selfMatches) matchTokens.push(child.name);
					matchTokens.push(...branch.matchTokens);
				} else if (selfMatches) {
					const assetEntry: MediaBrowserEntry = {
						...child,
						depth,
					};
					entries.set(assetEntry.id, assetEntry);
					rows.push(assetEntry);
					matchTokens.push(child.name);
				}
			}
			return { rows, matchTokens };
		};
		const { rows: files } = collectMatchingBranch(selectedFolderId, 0);
		return { entries, files, folderChain, currentFolderId: selectedFolderId };
	}

	const expandedSet = expandedFolderIds ?? new Set<string>();
	const files: MediaBrowserEntry[] = [];
	const visitFolder = (folderId: string, depth: number) => {
		for (const child of directChildrenOf(folderId)) {
			if (child.kind === "folder") {
				if (visitedTree.has(child.sourceId)) continue;
				const isExpanded = expandedSet.has(child.sourceId);
				const folderEntry: MediaBrowserEntry = {
					...child,
					depth,
					expanded: isExpanded,
				};
				entries.set(folderEntry.id, folderEntry);
				files.push(folderEntry);
				if (isExpanded && child.hasChildren) {
					visitedTree.add(child.sourceId);
					visitFolder(child.sourceId, depth + 1);
				}
			} else {
				const assetEntry: MediaBrowserEntry = {
					...child,
					depth,
				};
				entries.set(assetEntry.id, assetEntry);
				files.push(assetEntry);
			}
		}
	};
	visitFolder(selectedFolderId, 0);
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
