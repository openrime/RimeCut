import { expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import type { MediaAsset } from "@/lib/media/types";
import { useGenaiReferencesStore } from "@/stores/genai-references-store";
import { createToolContext } from "../../tool-context";
import { createGenaiReferenceTools } from "../genai-reference-tools";

let projectId = "project-a";
const assets: MediaAsset[] = [
	{
		id: "image-a",
		name: "Portrait",
		type: "image",
		source: { kind: "native-path", path: "C:/media/portrait.png" },
	},
	{
		id: "video-a",
		name: "Clip",
		type: "video",
		source: { kind: "native-path", path: "C:/media/clip.mp4" },
	},
];
const editor = Object.create(null) as EditorCore;
Object.assign(editor, {
	project: { getActive: () => ({ metadata: { id: projectId } }) },
	media: { getAssets: () => assets },
});
const ctx = createToolContext(() => editor);

test("Agent and panel share project-scoped slots for add, replace, role, remove and clear", async () => {
	useGenaiReferencesStore.setState({ byProject: {} });
	const tools = createGenaiReferenceTools(ctx);
	const get = tools.find((tool) => tool.name === "get_genai_references");
	const manage = tools.find((tool) => tool.name === "manage_genai_reference");
	if (!get || !manage) throw new Error("GenAI reference tools missing");
	const added = await manage.execute({
		action: "add",
		mediaId: "image-a",
		role: "first_frame",
	});
	expect(added.success).toBe(true);
	const slotId = (added.data as { slotId: string }).slotId;
	await expect(get.execute({})).resolves.toMatchObject({
		data: { slots: [{ mediaAssetId: "image-a", role: "first_frame" }] },
	});
	await manage.execute({
		action: "update",
		slotId,
		mediaId: "video-a",
		role: "last_frame",
	});
	expect(
		useGenaiReferencesStore.getState().byProject[projectId]?.[0],
	).toMatchObject({ mediaAssetId: "video-a", role: "last_frame" });
	projectId = "project-b";
	expect(await get.execute({})).toMatchObject({ data: { slots: [] } });
	projectId = "project-a";
	await manage.execute({ action: "remove", slotId });
	expect(useGenaiReferencesStore.getState().byProject[projectId]).toEqual([]);
	await manage.execute({ action: "add", mediaId: "image-a" });
	await manage.execute({ action: "clear" });
	expect(useGenaiReferencesStore.getState().byProject[projectId]).toEqual([]);
});

test("unresolvable foreign media fails without changing reference slots", async () => {
	projectId = "project-c";
	const tool = createGenaiReferenceTools(ctx).find(
		(entry) => entry.name === "manage_genai_reference",
	);
	if (!tool) throw new Error("GenAI reference tool missing");
	const result = await tool.execute({ action: "add", mediaId: "unknown" });
	expect(result.success).toBe(false);
	expect(
		useGenaiReferencesStore.getState().byProject[projectId],
	).toBeUndefined();
});
