import { generateUUID } from "@/utils/id";
import type { TProjectSettings } from "@/lib/project/types";

export const MEDIA_ORGANIZATION_EXTENSION = "rimecut.mediaFolders";
export const MEDIA_ROOT_FOLDER_ID = "root";

export interface MediaFolder {
	id: string;
	name: string;
	parentId: string;
}

export interface MediaOrganization {
	folders: MediaFolder[];
	assetFolderIds: Record<string, string>;
}

const ROOT_FOLDER: MediaFolder = {
	id: MEDIA_ROOT_FOLDER_ID,
	name: "Media",
	parentId: MEDIA_ROOT_FOLDER_ID,
};

export function readMediaOrganization(
	settings: TProjectSettings | undefined,
): MediaOrganization {
	const raw = settings?.extensions?.[MEDIA_ORGANIZATION_EXTENSION];
	if (!raw || typeof raw !== "object") {
		return { folders: [ROOT_FOLDER], assetFolderIds: {} };
	}
	const value = raw as Partial<MediaOrganization>;
	const folders = Array.isArray(value.folders)
		? value.folders.filter(
				(folder): folder is MediaFolder =>
					typeof folder?.id === "string" &&
					folder.id !== MEDIA_ROOT_FOLDER_ID &&
					typeof folder.name === "string" &&
					typeof folder.parentId === "string",
			)
		: [];
	const folderIds = new Set([
		MEDIA_ROOT_FOLDER_ID,
		...folders.map((folder) => folder.id),
	]);
	const normalizedFolders = folders.map((folder) => ({
		...folder,
		parentId: folderIds.has(folder.parentId)
			? folder.parentId
			: MEDIA_ROOT_FOLDER_ID,
	}));
	const assetFolderIds: Record<string, string> = {};
	if (value.assetFolderIds && typeof value.assetFolderIds === "object") {
		for (const [assetId, folderId] of Object.entries(value.assetFolderIds)) {
			if (typeof folderId === "string" && folderIds.has(folderId)) {
				assetFolderIds[assetId] = folderId;
			}
		}
	}
	return { folders: [ROOT_FOLDER, ...normalizedFolders], assetFolderIds };
}

export function createMediaFolder(
	organization: MediaOrganization,
	name: string,
	parentId: string,
): MediaOrganization {
	const trimmed = name.trim();
	if (!trimmed) return organization;
	return {
		...organization,
		folders: [
			...organization.folders,
			{ id: generateUUID(), name: trimmed, parentId },
		],
	};
}

export function updateMediaFolder(
	organization: MediaOrganization,
	folderId: string,
	patch: Partial<Pick<MediaFolder, "name" | "parentId">>,
): MediaOrganization {
	return {
		...organization,
		folders: organization.folders.map((folder) =>
			folder.id === folderId && folder.id !== MEDIA_ROOT_FOLDER_ID
				? { ...folder, ...patch }
				: folder,
		),
	};
}

export function removeMediaFolder(
	organization: MediaOrganization,
	folderId: string,
): MediaOrganization {
	if (folderId === MEDIA_ROOT_FOLDER_ID) return organization;
	const folder = organization.folders.find((entry) => entry.id === folderId);
	if (!folder) return organization;
	const folders = organization.folders
		.filter((entry) => entry.id !== folderId)
		.map((entry) =>
			entry.parentId === folderId
				? { ...entry, parentId: folder.parentId }
				: entry,
		);
	const assetFolderIds = Object.fromEntries(
		Object.entries(organization.assetFolderIds).map(
			([assetId, assignedFolderId]) => [
				assetId,
				assignedFolderId === folderId ? folder.parentId : assignedFolderId,
			],
		),
	);
	return { folders, assetFolderIds };
}

export function folderChildren(
	organization: MediaOrganization,
	parentId: string,
): MediaFolder[] {
	return organization.folders.filter(
		(folder) =>
			folder.id !== MEDIA_ROOT_FOLDER_ID && folder.parentId === parentId,
	);
}
