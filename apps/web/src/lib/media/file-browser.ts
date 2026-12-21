import type { FileData } from "chonky2";
import {
	MEDIA_ROOT_FOLDER_ID,
	removeMediaFolder,
	updateMediaFolder,
} from "./folders";
import type { MediaOrganization } from "./folders";
import type {
	NetworkRemoteEntry,
	NetworkSourceSummary,
} from "./network-source-utils";
import type { MediaAsset } from "./types";

export type MediaBrowserViewMode = "grid" | "tree";
export type MediaBrowserSortKey = "name" | "type" | "duration" | "size";
export type MediaBrowserSortOrder = "asc" | "desc";

export interface MediaBrowserEntry extends FileData {
	kind: "folder" | "asset" | "network-folder" | "network-file";
	sourceId: string;
	parentFolderId: string;
	depth: number;
	hasChildren: boolean;
	expanded?: boolean;
	networkSourceId?: string;
	remotePath?: string;
	isNetworkRoot?: boolean;
	networkLoaded?: boolean;
	networkLoading?: boolean;
}

const NETWORK_FOLDER_PREFIX = "netdir:";
const NETWORK_FILE_PREFIX = "netfile:";

export function mediaBrowserId(kind: MediaBrowserEntry["kind"], id: string) {
	return `${kind}:${id}`;
}

export function normalizeBrowserRemotePath(rawPath: string): string {
	const trimmed = rawPath.trim().replaceAll("\\", "/");
	if (!trimmed || trimmed === "/") return "/";
	const segments = trimmed
		.split("/")
		.filter((segment) => segment.length > 0 && segment !== ".");
	return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

export function networkFolderSourceId(
	networkSourceId: string,
	remotePath: string,
): string {
	return `${NETWORK_FOLDER_PREFIX}${encodeURIComponent(networkSourceId)}:${normalizeBrowserRemotePath(remotePath)}`;
}

export function networkFileSourceId(
	networkSourceId: string,
	remotePath: string,
): string {
	return `${NETWORK_FILE_PREFIX}${encodeURIComponent(networkSourceId)}:${normalizeBrowserRemotePath(remotePath)}`;
}

export function parseNetworkFolderSourceId(
	folderId: string,
): { networkSourceId: string; remotePath: string } | null {
	if (!folderId.startsWith(NETWORK_FOLDER_PREFIX)) return null;
	const rest = folderId.slice(NETWORK_FOLDER_PREFIX.length);
	const sep = rest.indexOf(":");
	if (sep <= 0) return null;
	try {
		return {
			networkSourceId: decodeURIComponent(rest.slice(0, sep)),
			remotePath: normalizeBrowserRemotePath(rest.slice(sep + 1)),
		};
	} catch {
		return null;
	}
}

export function isFolderEntryKind(kind: MediaBrowserEntry["kind"]): boolean {
	return kind === "folder" || kind === "network-folder";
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

function buildNetworkAncestorPaths(
	basePath: string,
	targetPath: string,
): string[] | null {
	const normBase = normalizeBrowserRemotePath(basePath);
	const normTarget = normalizeBrowserRemotePath(targetPath);
	if (normTarget === normBase) return [normBase];
	const basePrefix = normBase === "/" ? "/" : `${normBase}/`;
	if (!normTarget.startsWith(basePrefix)) return null;
	const remainder = normTarget.slice(basePrefix.length);
	const chain = [normBase];
	let cursor = normBase === "/" ? "" : normBase;
	for (const seg of remainder.split("/").filter(Boolean)) {
		cursor = `${cursor}/${seg}`;
		chain.push(cursor);
	}
	return chain;
}

export function collectAncestorFolderIds(
	organization: MediaOrganization,
	folderId: string,
	stopAtFolderId = MEDIA_ROOT_FOLDER_ID,
	networkSources: readonly NetworkSourceSummary[] = [],
): { folderIds: string[]; withinStopFolder: boolean } {
	if (folderId === stopAtFolderId) {
		return { folderIds: [], withinStopFolder: true };
	}
	const parsedNet = parseNetworkFolderSourceId(folderId);
	if (parsedNet) {
		const source = networkSources.find(
			(item) => item.id === parsedNet.networkSourceId,
		);
		if (!source) {
			return { folderIds: [], withinStopFolder: false };
		}
		const pathChain = buildNetworkAncestorPaths(
			source.basePath,
			parsedNet.remotePath,
		);
		if (!pathChain) {
			return { folderIds: [], withinStopFolder: false };
		}
		const fullIds = pathChain.map((remotePath) =>
			networkFolderSourceId(source.id, remotePath),
		);
		if (stopAtFolderId === MEDIA_ROOT_FOLDER_ID) {
			return { folderIds: fullIds, withinStopFolder: true };
		}
		const stopIndex = fullIds.indexOf(stopAtFolderId);
		if (stopIndex >= 0) {
			return {
				folderIds: fullIds.slice(stopIndex + 1),
				withinStopFolder: true,
			};
		}
		return { folderIds: fullIds, withinStopFolder: false };
	}

	const folderMap = new Map(
		organization.folders.map((folder) => [folder.id, folder]),
	);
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
	networkSources = [],
	networkDirectories,
	loadingNetworkFolderIds,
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
	networkSources?: readonly NetworkSourceSummary[];
	networkDirectories?: ReadonlyMap<string, readonly NetworkRemoteEntry[]>;
	loadingNetworkFolderIds?: ReadonlySet<string>;
}) {
	const folderMap = new Map(
		organization.folders.map((folder) => [folder.id, folder]),
	);
	const assetMap = new Map<string, MediaAsset>();
	const entries = new Map<string, MediaBrowserEntry>();
	const childrenByFolder = new Map<string, string[]>();
	const appendChild = (parentId: string, entryId: string) => {
		const list = childrenByFolder.get(parentId);
		if (!list) {
			childrenByFolder.set(parentId, [entryId]);
			return;
		}
		if (!list.includes(entryId)) list.push(entryId);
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

	const networkFolderEntriesBySourceId = new Map<string, MediaBrowserEntry>();
	const visitedNetDirs = new Set<string>();

	const registerNetworkDirectory = ({
		source,
		remotePath,
		displayName,
		parentFolderId,
		isRoot,
	}: {
		source: NetworkSourceSummary;
		remotePath: string;
		displayName: string;
		parentFolderId: string;
		isRoot: boolean;
	}) => {
		const normPath = normalizeBrowserRemotePath(remotePath);
		const folderSourceId = networkFolderSourceId(source.id, normPath);
		if (visitedNetDirs.has(folderSourceId)) return;
		visitedNetDirs.add(folderSourceId);

		const entryId = mediaBrowserId("network-folder", folderSourceId);
		appendChild(parentFolderId, entryId);

		const cached = networkDirectories?.get(folderSourceId);
		const isLoaded = cached !== undefined;
		const isLoading = loadingNetworkFolderIds?.has(folderSourceId) ?? false;

		if (cached) {
			for (const remoteItem of cached) {
				const childPath = normalizeBrowserRemotePath(remoteItem.remotePath);
				if (remoteItem.isDir) {
					registerNetworkDirectory({
						source,
						remotePath: childPath,
						displayName: remoteItem.name,
						parentFolderId: folderSourceId,
						isRoot: false,
					});
				} else {
					const fileSourceId = networkFileSourceId(source.id, childPath);
					const fileEntryId = mediaBrowserId("network-file", fileSourceId);
					appendChild(folderSourceId, fileEntryId);
					entries.set(fileEntryId, {
						id: fileEntryId,
						kind: "network-file",
						sourceId: fileSourceId,
						parentFolderId: folderSourceId,
						depth: 0,
						hasChildren: false,
						name: remoteItem.name,
						...(remoteItem.size != null ? { size: remoteItem.size } : {}),
						...(remoteItem.modifiedMs != null
							? { modDate: new Date(remoteItem.modifiedMs) }
							: {}),
						isDir: false,
						renamable: false,
						draggable: false,
						droppable: false,
						networkSourceId: source.id,
						remotePath: childPath,
					});
				}
			}
		}

		const childrenCount = childrenByFolder.get(folderSourceId)?.length ?? 0;
		const folderEntry: MediaBrowserEntry = {
			id: entryId,
			kind: "network-folder",
			sourceId: folderSourceId,
			parentFolderId,
			depth: 0,
			hasChildren: !isLoaded || childrenCount > 0,
			name: displayName,
			isDir: true,
			renamable: false,
			draggable: false,
			droppable: false,
			...(isLoaded ? { childrenCount } : {}),
			networkSourceId: source.id,
			remotePath: normPath,
			isNetworkRoot: isRoot,
			networkLoaded: isLoaded,
			networkLoading: isLoading,
		};
		entries.set(entryId, folderEntry);
		networkFolderEntriesBySourceId.set(folderSourceId, folderEntry);
	};

	for (const source of networkSources) {
		registerNetworkDirectory({
			source,
			remotePath: source.basePath,
			displayName: source.name,
			parentFolderId: MEDIA_ROOT_FOLDER_ID,
			isRoot: true,
		});
	}

	// Ensure direct Grid navigation into an uncached nested network path still has a complete chain.
	const parsedCurrentNet = parseNetworkFolderSourceId(currentFolderId);
	if (
		parsedCurrentNet &&
		!networkFolderEntriesBySourceId.has(currentFolderId)
	) {
		const activeNetSource = networkSources.find(
			(item) => item.id === parsedCurrentNet.networkSourceId,
		);
		if (activeNetSource) {
			const chainPaths = buildNetworkAncestorPaths(
				activeNetSource.basePath,
				parsedCurrentNet.remotePath,
			);
			if (chainPaths) {
				let parentId = MEDIA_ROOT_FOLDER_ID;
				for (let index = 0; index < chainPaths.length; index += 1) {
					const pathItem = chainPaths[index];
					const folderSourceId = networkFolderSourceId(
						activeNetSource.id,
						pathItem,
					);
					if (!networkFolderEntriesBySourceId.has(folderSourceId)) {
						const segName =
							index === 0
								? activeNetSource.name
								: (pathItem.split("/").filter(Boolean).pop() ?? pathItem);
						registerNetworkDirectory({
							source: activeNetSource,
							remotePath: pathItem,
							displayName: segName,
							parentFolderId: parentId,
							isRoot: index === 0,
						});
					}
					parentId = folderSourceId;
				}
			}
		}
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

	const currentNetworkEntry =
		networkFolderEntriesBySourceId.get(currentFolderId);
	const currentLocalFolder = currentNetworkEntry
		? undefined
		: (folderMap.get(currentFolderId) ?? folderMap.get(MEDIA_ROOT_FOLDER_ID));
	const selectedFolderId =
		currentNetworkEntry?.sourceId ??
		currentLocalFolder?.id ??
		MEDIA_ROOT_FOLDER_ID;

	const folderChain: MediaBrowserEntry[] = [];
	if (currentNetworkEntry) {
		const visitedChain = new Set<string>();
		let cursor: MediaBrowserEntry | undefined = currentNetworkEntry;
		while (cursor && !visitedChain.has(cursor.sourceId)) {
			visitedChain.add(cursor.sourceId);
			folderChain.unshift(cursor);
			if (cursor.parentFolderId === MEDIA_ROOT_FOLDER_ID) break;
			cursor = networkFolderEntriesBySourceId.get(cursor.parentFolderId);
		}
		const rootEntry = entries.get(
			mediaBrowserId("folder", MEDIA_ROOT_FOLDER_ID),
		);
		if (rootEntry) folderChain.unshift(rootEntry);
	} else {
		const visitedChain = new Set<string>();
		let folder = currentLocalFolder;
		while (folder && !visitedChain.has(folder.id)) {
			visitedChain.add(folder.id);
			const entry = entries.get(mediaBrowserId("folder", folder.id));
			if (entry) folderChain.unshift(entry);
			if (folder.id === MEDIA_ROOT_FOLDER_ID) break;
			folder = folderMap.get(folder.parentId);
		}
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
			const leftIsFolder = isFolderEntryKind(left.kind);
			const rightIsFolder = isFolderEntryKind(right.kind);
			if (foldersFirst && leftIsFolder !== rightIsFolder) {
				return leftIsFolder ? -1 : 1;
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
				if (isFolderEntryKind(child.kind)) {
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
					const leafEntry: MediaBrowserEntry = {
						...child,
						depth,
					};
					entries.set(leafEntry.id, leafEntry);
					rows.push(leafEntry);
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
			if (isFolderEntryKind(child.kind)) {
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
				const leafEntry: MediaBrowserEntry = {
					...child,
					depth,
				};
				entries.set(leafEntry.id, leafEntry);
				files.push(leafEntry);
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
	const movableEntries = entries.filter(
		(entry) => entry.kind === "folder" || entry.kind === "asset",
	);
	if (movableEntries.length === 0) return organization;
	for (const entry of movableEntries) {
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
	for (const entry of movableEntries) {
		if (entry.kind === "folder") {
			result = updateMediaFolder(result, entry.sourceId, {
				parentId: destinationId,
			});
		} else if (entry.kind === "asset") {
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
