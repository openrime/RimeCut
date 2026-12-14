import { describe, expect, test } from "bun:test";
import {
	MEDIA_ORGANIZATION_EXTENSION,
	MEDIA_ROOT_FOLDER_ID,
	createMediaFolder,
	folderChildren,
	readMediaOrganization,
	removeMediaFolder,
	updateMediaFolder,
} from "./folders";

describe("media folder organization", () => {
	test("legacy projects start with all media at the root", () => {
		expect(readMediaOrganization(undefined)).toEqual({
			folders: [
				{
					id: MEDIA_ROOT_FOLDER_ID,
					name: "Media",
					parentId: MEDIA_ROOT_FOLDER_ID,
				},
			],
			assetFolderIds: {},
		});
	});

	test("creates nested folders and lists only direct children", () => {
		const root = readMediaOrganization(undefined);
		const withFolder = createMediaFolder(root, "Travel", MEDIA_ROOT_FOLDER_ID);
		const travel = withFolder.folders.find(
			(folder) => folder.name === "Travel",
		);
		expect(travel).toBeDefined();
		if (!travel) throw new Error("Travel folder was not created");
		const nested = createMediaFolder(withFolder, "Japan", travel.id);

		expect(folderChildren(nested, MEDIA_ROOT_FOLDER_ID)).toEqual([travel]);
		expect(folderChildren(nested, travel.id)).toHaveLength(1);
	});

	test("removing a folder reparents its children and assets", () => {
		const root = readMediaOrganization(undefined);
		const withFolder = createMediaFolder(root, "Travel", MEDIA_ROOT_FOLDER_ID);
		const travel = withFolder.folders.find(
			(folder) => folder.name === "Travel",
		);
		expect(travel).toBeDefined();
		if (!travel) throw new Error("Travel folder was not created");
		const withChild = createMediaFolder(withFolder, "Japan", travel.id);
		const japan = withChild.folders.find((folder) => folder.name === "Japan");
		expect(japan).toBeDefined();
		if (!japan) throw new Error("Japan folder was not created");
		const assigned = {
			...withChild,
			assetFolderIds: { clip: travel.id, photo: japan.id },
		};

		const removed = removeMediaFolder(assigned, travel.id);
		expect(
			removed.folders.find((folder) => folder.name === "Japan")?.parentId,
		).toBe(MEDIA_ROOT_FOLDER_ID);
		expect(removed.assetFolderIds).toEqual({
			clip: MEDIA_ROOT_FOLDER_ID,
			photo: japan.id,
		});
	});

	test("normalizes unknown folder references and protects root", () => {
		const organization = readMediaOrganization({
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 1920, height: 1080 },
			background: { type: "color", color: "#000" },
			extensions: {
				[MEDIA_ORGANIZATION_EXTENSION]: {
					folders: [{ id: "known", name: "Known", parentId: "missing" }],
					assetFolderIds: { clip: "missing" },
				},
			},
		});
		expect(organization.folders[1]?.parentId).toBe(MEDIA_ROOT_FOLDER_ID);
		expect(organization.assetFolderIds).toEqual({});
		expect(removeMediaFolder(organization, MEDIA_ROOT_FOLDER_ID)).toEqual(
			organization,
		);
		expect(
			updateMediaFolder(organization, MEDIA_ROOT_FOLDER_ID, { name: "Changed" })
				.folders[0]?.name,
		).toBe("Media");
	});
});
