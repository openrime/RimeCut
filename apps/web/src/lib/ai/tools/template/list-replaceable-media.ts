import type { AgentTool } from "rimeagent";
import { READ_ANNOTATIONS } from "../annotations";
import type { TemplateClipElement } from "@/lib/timeline/types";
import type { ToolContext } from "../tool-context";

interface ReplaceableSlot {
	elementId: string;
	name: string;
	type: "video" | "image";
	currentAsset: string;
}

export function createListReplaceableMediaTool(ctx: ToolContext): AgentTool {
	return {
		name: "list_replaceable_media",
		annotations: READ_ANNOTATIONS,
		description:
			"List replaceable media slots in a TemplateClipElement or in the current scene. " +
			"If elementId is provided and points to a template-clip, lists its replaceable media slots. " +
			"If elementId is omitted, scans the current scene for elements with replaceable: true.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description:
						"Optional TemplateClipElement ID (full, 8-char prefix, or name). If omitted, scans current scene.",
				},
			},
		},
		async execute(args) {
			const elementQuery = args.elementId as string | undefined;

			if (elementQuery) {
				const resolved = ctx.resolve.element(elementQuery);
				if (!resolved) {
					return {
						success: false,
						message: `Element "${elementQuery}" not found. Use get_timeline to see available elements.`,
					};
				}

				if (resolved.element.type !== "template-clip") {
					return {
						success: false,
						message: `Element "${resolved.element.name}" is a ${resolved.element.type}, not a template-clip. Omit elementId to scan the current scene for replaceable elements.`,
					};
				}

				const clip = resolved.element as TemplateClipElement;
				const slots: ReplaceableSlot[] = clip.templateMeta.replaceableMedia.map(
					(m) => ({
						elementId: m.elementId,
						name: m.name,
						type: m.type,
						currentAsset: clip.mediaOverrides[m.elementId] ?? m.currentAsset,
					}),
				);

				if (slots.length === 0) {
					return {
						success: true,
						message: `TemplateClip "${clip.templateMeta.name}" has no replaceable media slots.`,
						data: { slots: [] },
					};
				}

				const lines = slots.map(
					(s) =>
						`  - "${s.name}" (${s.type}, slotId: ${s.elementId}, current: ${s.currentAsset})`,
				);
				return {
					success: true,
					message: `TemplateClip "${clip.templateMeta.name}" has ${slots.length} replaceable slot(s):\n${lines.join("\n")}\n\nUse replace_template_media with the elementId of this clip and slotId to replace.`,
					data: { slots },
				};
			}

			const scene = ctx.editor().scenes.getActiveSceneOrNull();
			if (!scene) {
				return {
					success: false,
					message: "No active scene.",
				};
			}

			const slots: ReplaceableSlot[] = [];
			const allTracks = [scene.tracks.main, ...scene.tracks.overlay];

			for (const track of allTracks) {
				for (const el of track.elements) {
					if (
						(el.type === "video" || el.type === "image") &&
						(el as { replaceable?: boolean }).replaceable
					) {
						slots.push({
							elementId: el.id,
							name: el.name,
							type: el.type,
							currentAsset: (el as { mediaId: string }).mediaId,
						});
					}
				}
			}

			if (slots.length === 0) {
				return {
					success: true,
					message: `Scene "${scene.name}" has no replaceable media elements.`,
					data: { slots: [] },
				};
			}

			const lines = slots.map(
				(s) =>
					`  - "${s.name}" (${s.type}, elementId: ${s.elementId.slice(0, 8)}, current: ${s.currentAsset})`,
			);
			return {
				success: true,
				message: `Scene "${scene.name}" has ${slots.length} replaceable element(s):\n${lines.join("\n")}\n\nUse replace_template_media with the elementId to replace.`,
				data: { slots },
			};
		},
	};
}
