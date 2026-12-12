import { describe, expect, spyOn, test } from "bun:test";
import type { EditorCore } from "@/core";
import { TemplateManager } from "../template-manager";
import { storageService } from "@/services/storage/service";
import type { TScene } from "@/lib/timeline/types";
import type { MediaAsset } from "@/lib/media/types";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";

function editorWithProject(projectId: string | null): EditorCore {
	return {
		project: {
			getActive: () =>
				projectId ? ({ metadata: { id: projectId } } as never) : null,
		},
	} as unknown as EditorCore;
}

function sceneWithVideo(mediaId: string): TScene {
	return {
		id: "scene-1",
		name: "Scene",
		isMain: true,
		bookmarks: [],
		tracks: {
			main: {
				id: "track-main",
				type: "video",
				elements: [
					{
						id: "v1",
						type: "video",
						mediaId,
						name: "Hero",
						startTime: 0,
						duration: 1000,
					},
				],
			},
			overlay: [],
			audio: [],
		},
	} as unknown as TScene;
}

describe("TemplateManager.saveAsTemplate asset collection", () => {
	test("collects file-backed media into assets when metadata omits them", async () => {
		const file = new File(["vid"], "hero.mp4", { type: "video/mp4" });
		const load = spyOn(storageService, "loadMediaAsset").mockResolvedValue({
			id: "m-1",
			name: "hero.mp4",
			type: "video",
			size: file.size,
			lastModified: 0,
			source: { kind: "file", file },
		} as never);

		const manager = new TemplateManager(editorWithProject("prj-1"));
		const template = await manager.saveAsTemplate(sceneWithVideo("m-1"), {
			name: "My Template",
		});

		expect(load).toHaveBeenCalledWith({ projectId: "prj-1", id: "m-1" });
		expect(template.assets).toHaveLength(1);
		expect(template.assets[0].id).toBe("m-1");
		expect(template.assets[0].placeholder).toBe(false);
		expect(template.assets[0].embedded).toStartWith("data:video/mp4;base64,");
		load.mockRestore();
	});

	test("respects explicitly provided assets (caller keeps control)", async () => {
		const load = spyOn(storageService, "loadMediaAsset");
		const manager = new TemplateManager(editorWithProject("prj-1"));

		const template = await manager.saveAsTemplate(sceneWithVideo("m-1"), {
			name: "Explicit",
			assets: [
				{
					id: "placeholder-1",
					type: "video",
					name: "Background Media",
					placeholder: true,
				},
			],
		});

		expect(load).not.toHaveBeenCalled();
		expect(template.assets).toHaveLength(1);
		expect(template.assets[0].id).toBe("placeholder-1");
		load.mockRestore();
	});

	test.each([
		"",
		"/effects/template_thumb.webp",
		"data:image/jpeg;base64,existing",
	])("saves packaged video with existing artwork '%s' without opening its decoder", async (thumbnail) => {
		const bytes = await Bun.file(
			new URL(
				"../../../../../../tests/ui_automation/fixtures/test-video.mp4",
				import.meta.url,
			),
		).arrayBuffer();
		const file = new File([bytes], "hero.mp4", { type: "video/mp4" });
		const asset: MediaAsset = {
			id: "m-1",
			name: file.name,
			type: "video",
			size: file.size,
			lastModified: file.lastModified,
			source: { kind: "file", file },
		};
		const load = spyOn(storageService, "loadMediaAsset").mockResolvedValue(
			asset,
		);
		const coldDecoder = spyOn(
			mediaInputSourceAdapter,
			"create",
		).mockImplementation(() => {
			throw new Error("Cold decoding is unavailable during template save");
		});
		const manager = new TemplateManager(editorWithProject("prj-1"));
		try {
			await manager.saveAsTemplate(sceneWithVideo("m-1"), {
				name: "Packaged video",
				thumbnail,
				assets: [
					{
						id: "m-1",
						type: "video",
						name: "hero.mp4",
						placeholder: false,
						sourceProjectId: "prj-1",
					},
				],
			});
			expect(coldDecoder).not.toHaveBeenCalled();
		} finally {
			load.mockRestore();
			coldDecoder.mockRestore();
		}
	});

	test("throws when no active project provides storage context", async () => {
		const manager = new TemplateManager(editorWithProject(null));
		await expect(
			manager.saveAsTemplate(sceneWithVideo("m-1"), { name: "Orphan" }),
		).rejects.toThrow(/active project/i);
	});
});
