import type { ToolContext } from "../tool-context";
import { domainTool, enumArg, stringArg } from "../domain-tool";
import { READ_ANNOTATIONS } from "../annotations";
import { useGenaiReferencesStore } from "@/stores/genai-references-store";
import { resolveMediaAsset } from "../media/resolve-media";

export function createGenaiReferenceTools(ctx: ToolContext) {
	const scope = () => ctx.editor().project.getActive().metadata.id;
	return [
		domainTool(
			"get_genai_references",
			"Inspect the active project GenAI panel reference slots before changing them.",
			{},
			[],
			() => ({
				slots: useGenaiReferencesStore.getState().byProject[scope()] ?? [],
			}),
			READ_ANNOTATIONS,
		),
		domainTool(
			"manage_genai_reference",
			"Add, replace, change the role of, remove or clear GenAI panel reference slots. Uses existing project media; no upload or generation occurs.",
			{
				action: enumArg("add", "update", "remove", "clear"),
				slotId: stringArg,
				mediaId: stringArg,
				role: enumArg("first_frame", "last_frame"),
			},
			["action"],
			(args) => {
				const editor = ctx.editor();
				const projectId = scope();
				const store = useGenaiReferencesStore.getState();
				const prior = store.byProject[projectId] ?? [];
				if (args.action === "clear") {
					store.setReferences(projectId, []);
					return { slots: [] };
				}
				const existing = prior.find((slot) => slot.id === args.slotId);
				if (args.action !== "add" && !existing)
					throw new Error("Reference slot not found in the active project.");
				if (args.action === "remove") {
					const slots = prior.filter((slot) => slot.id !== existing?.id);
					store.setReferences(projectId, slots);
					return { slots };
				}
				if (args.action === "add" && !args.mediaId)
					throw new Error("mediaId is required when adding a reference.");
				if (
					args.action === "update" &&
					args.mediaId === undefined &&
					args.role === undefined
				)
					throw new Error("Supply mediaId or role to update a reference.");
				const media = resolveMediaAsset(
					editor.media.getAssets(),
					(args.mediaId ?? existing?.mediaAssetId) as string,
				);
				if (!media || (media.type !== "image" && media.type !== "video"))
					throw new Error(
						"Reference must resolve to an image or video in the active project.",
					);
				const slot = {
					id: existing?.id ?? crypto.randomUUID(),
					mediaAssetId: media.id,
					name: media.name,
					role: (args.role ?? existing?.role ?? "first_frame") as
						| "first_frame"
						| "last_frame",
				};
				const slots =
					args.action === "add"
						? [...prior, slot]
						: prior.map((entry) => (entry.id === slot.id ? slot : entry));
				store.setReferences(projectId, slots);
				return { slotId: slot.id, slots };
			},
		),
	];
}
