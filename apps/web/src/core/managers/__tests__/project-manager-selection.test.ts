import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { EditorCore } from "@/core";
import type { TProject } from "@/lib/project/types";
import { ProjectManager } from "../project-manager";
import { storageService } from "@/services/storage/service";

// `ensureStorageMigrations` walks the real IndexedDB adapter, which does not
// exist under bun test. Neutralize the migration runner only — the surface
// under test is selection clearing, not migration behavior.
mock.module("@/services/storage/migrations", () => ({
	CURRENT_PROJECT_VERSION: 32,
	migrations: [],
	runStorageMigrations: async () => ({ migratedCount: 0 }),
}));
mock.module("@/lib/fonts/google-fonts", () => ({
	loadFonts: async () => undefined,
}));

const project = {
	metadata: {
		id: "prj-selection",
		name: "Selection",
		duration: 0,
		createdAt: new Date(0),
		updatedAt: new Date(0),
		// Non-data-URL thumbnail: `isBlankProjectThumbnail` returns false
		// immediately, keeping loadProject off the saveCurrentProject path.
		thumbnail: "blob:thumbnail",
	},
	scenes: [
		{
			id: "scene-1",
			name: "Main",
			order: 0,
			isMain: true,
			bookmarks: [],
			tracks: {
				main: {
					id: "track-main",
					type: "video",
					elements: [
						{
							id: "element-1",
							type: "video",
							mediaId: "media-1",
							startTime: 0,
							duration: 1000,
						},
					],
				},
				overlay: [],
				audio: [],
			},
		},
	],
	currentSceneId: "scene-1",
	settings: {
		fps: { numerator: 30, denominator: 1 },
		canvasSize: { width: 1920, height: 1080 },
		background: { type: "color", color: "#000" },
	},
	version: 1,
} as unknown as TProject;

const mediaAssets = [
	{
		id: "media-1",
		projectId: "prj-selection",
		type: "video",
		name: "clip.insv",
		source: { kind: "file" },
		url: "blob:media-1",
		panoramic: {
			projection: "fisheye",
			needsStitching: true,
			sourceDevice: "insta360",
			trackCount: 2,
		},
	},
];

function buildEditor(): {
	editor: EditorCore;
	selectionCalls: string[];
} {
	const selectionCalls: string[] = [];
	const editor = {
		save: {
			pause: () => selectionCalls.push("save:pause"),
			resume: () => selectionCalls.push("save:resume"),
			markDirty: () => undefined,
		},
		media: {
			clearAllAssets: () => selectionCalls.push("media:clear"),
			loadProjectMedia: async () => selectionCalls.push("media:load"),
		},
		scenes: {
			clearScenes: () => selectionCalls.push("scenes:clear"),
			initializeScenes: () => selectionCalls.push("scenes:init"),
			getActiveScene: () => project.scenes[0],
			getActiveSceneOrNull: () => project.scenes[0],
			getScenes: () => project.scenes,
		},
		selection: {
			clearSelection: () => selectionCalls.push("selection:clear"),
			getSelectedElements: () => [],
		},
		command: {
			clear: () => undefined,
			restore: () => undefined,
			push: () => undefined,
		},
	} as unknown as EditorCore;
	return { editor, selectionCalls };
}

afterEach(() => {
	spyOn(storageService, "loadProject").mockRestore();
	spyOn(storageService, "loadAllMediaAssets").mockRestore();
});

test("loadProject clears stale selection alongside scenes and media", async () => {
	const { editor, selectionCalls } = buildEditor();
	const manager = new ProjectManager(editor);
	const load = spyOn(storageService, "loadProject").mockResolvedValue({
		project,
	});
	spyOn(storageService, "loadAllMediaAssets").mockResolvedValue(
		mediaAssets as never,
	);

	await manager.loadProject({ id: "prj-selection" });

	expect(load).toHaveBeenCalledTimes(1);
	expect(selectionCalls).toContain("selection:clear");
});

test("concurrent opens of the same project wait for the same restored media", async () => {
	const { editor } = buildEditor();
	const manager = new ProjectManager(editor);
	const load = spyOn(storageService, "loadProject").mockResolvedValue({
		project,
	});
	const reading = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const assets: string[] = [];
	spyOn(editor.media, "loadProjectMedia").mockImplementation(async () => {
		reading.resolve();
		await release.promise;
		assets.push("media-1");
	});
	const open = () =>
		manager.loadProject({ id: project.metadata.id }).then(() => [...assets]);

	const first = open();
	await reading.promise;
	const second = open();
	release.resolve();

	expect(await Promise.all([first, second])).toEqual([
		["media-1"],
		["media-1"],
	]);
	expect(load).toHaveBeenCalledTimes(1);
});

test("rapid project changes leave the latest project's document and media together", async () => {
	const { editor } = buildEditor();
	const manager = new ProjectManager(editor);
	const reading = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const load = spyOn(storageService, "loadProject").mockImplementation(
		async ({ id }) => {
			if (id === "first") {
				reading.resolve();
				await release.promise;
			}
			return { project: { ...project, metadata: { ...project.metadata, id } } };
		},
	);
	let mediaOwner = "";
	spyOn(editor.media, "loadProjectMedia").mockImplementation(
		async ({ projectId }) => {
			mediaOwner = projectId;
		},
	);
	const first = manager.loadProject({ id: "first" });
	await reading.promise;
	const skipped = manager.loadProject({ id: "intermediate" });
	const latest = manager.loadProject({ id: "latest" });
	// Let already started storage reads complete in the opposite order.
	await new Promise((resolve) => setTimeout(resolve, 0));
	release.resolve();
	const results = await Promise.allSettled([first, skipped, latest]);

	expect(manager.getActive().metadata.id).toBe("latest");
	expect(mediaOwner).toBe("latest");
	expect(load.mock.calls.map(([{ id }]) => id)).toEqual(["first", "latest"]);
	expect(results[1]).toMatchObject({
		status: "rejected",
		reason: { name: "AbortError" },
	});
});

test("a failed restore can be retried and a later reopen reads the media again", async () => {
	const { editor } = buildEditor();
	const manager = new ProjectManager(editor);
	const load = spyOn(storageService, "loadProject")
		.mockRejectedValueOnce(new Error("Storage unavailable"))
		.mockResolvedValue({ project });
	const media = spyOn(editor.media, "loadProjectMedia");

	const open = () => manager.loadProject({ id: project.metadata.id });
	await expect(open()).rejects.toThrow("Storage unavailable");
	await open();
	await open();

	expect(load).toHaveBeenCalledTimes(3);
	expect(media).toHaveBeenCalledTimes(2);
});

test("defers missing project cover generation until post-session refreshProjectCoverIfNeeded", async () => {
	const { editor } = buildEditor();
	const manager = new ProjectManager(editor);
	const save = spyOn(manager, "saveCurrentProject").mockResolvedValue(
		undefined,
	);
	spyOn(storageService, "loadProject").mockResolvedValue({
		project: {
			...project,
			metadata: {
				...project.metadata,
				id: "prj-missing-cover",
				thumbnail: undefined,
			},
		},
	});

	await manager.loadProject({ id: "prj-missing-cover" });
	expect(save).not.toHaveBeenCalled();

	await manager.refreshProjectCoverIfNeeded("prj-missing-cover");
	expect(save).toHaveBeenCalledTimes(1);

	// Subsequent calls for the same open are a no-op
	await manager.refreshProjectCoverIfNeeded("prj-missing-cover");
	expect(save).toHaveBeenCalledTimes(1);
});
