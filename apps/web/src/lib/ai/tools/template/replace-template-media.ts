import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type {
	TemplateClipElement,
	VideoElement,
	ImageElement,
} from "@/lib/timeline/types";
import type { ToolContext } from "../tool-context";

export function createReplaceTemplateMediaTool(ctx: ToolContext): AgentTool {
	return {
		name: "replace_template_media",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Replace media in a template context. Two modes:\n" +
			"1. TemplateClip mode: provide elementId of a template-clip and slotId from list_replaceable_media → updates mediaOverrides.\n" +
			"2. Scene mode: provide elementId of a replaceable video/image element → directly replaces its mediaId.\n" +
			"Use list_replaceable_media first to discover available slots.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description:
						"Element ID of a template-clip or a replaceable video/image element (full, 8-char prefix, or name)",
				},
				slotId: {
					type: "string",
					description:
						"Slot elementId from the template-clip's replaceableMedia list. Required when elementId points to a template-clip.",
				},
				mediaAssetId: {
					type: "string",
					description: "The new media asset ID to use as replacement",
				},
			},
			required: ["elementId", "mediaAssetId"],
		},
		async execute(args) {
			const resolved = ctx.resolve.element(args.elementId as string);
			if (!resolved) {
				return {
					success: false,
					message: `Element "${args.elementId}" not found. Use get_timeline to see available elements.`,
				};
			}

			const { element } = resolved;
			const mediaAssetId = args.mediaAssetId as string;

			if (element.type === "template-clip") {
				const clip = element as TemplateClipElement;
				const slotId = args.slotId as string | undefined;

				if (!slotId) {
					const slotNames = clip.templateMeta.replaceableMedia.map(
						(m) => `"${m.name}" (slotId: ${m.elementId})`,
					);
					return {
						success: false,
						message: `slotId is required for template-clip elements. Available slots: ${slotNames.join(", ")}. Use list_replaceable_media to see all slots.`,
					};
				}

				const slot = clip.templateMeta.replaceableMedia.find(
					(m) => m.elementId === slotId,
				);
				if (!slot) {
					const available = clip.templateMeta.replaceableMedia.map(
						(m) => `"${m.name}" (${m.elementId})`,
					);
					return {
						success: false,
						message: `Slot "${slotId}" not found in this template-clip. Available: ${available.join(", ")}`,
					};
				}

				const asset = ctx
					.editor()
					.media.getAssets()
					.find((entry) => entry.id === mediaAssetId);
				if (!asset || asset.type !== slot.type)
					return {
						success: false,
						message: "Replacement media is missing or has the wrong type.",
					};
				await ctx.editor().timeline.editElement({
					trackId: resolved.track.id,
					elementId: clip.id,
					intent: {
						action: "set-template-override",
						targetElementId: slotId,
						override: {
							kind: "media",
							mediaId: asset.id,
							trimStart: 0 as VideoElement["trimStart"],
						},
					},
				});
				return {
					success: true,
					message: "Template media slot replaced.",
					undoable: true,
					data: { elementId: clip.id, slotId, mediaAssetId },
				};
			}

			if (element.type === "video" || element.type === "image") {
				const mediaElement = element as VideoElement | ImageElement;
				if (!mediaElement.replaceable) {
					return {
						success: false,
						message: `Element "${element.name}" is not marked as replaceable. Only elements with replaceable: true (template placeholders) can be replaced. Use update_element to modify non-template elements.`,
					};
				}

				const editor = ctx.editor();
				try {
					await editor.timeline.editElement({
						trackId: resolved.track.id,
						elementId: mediaElement.id,
						intent: {
							action: "replace-media",
							mediaId: mediaAssetId,
							mediaType: mediaElement.type,
							trimStart: mediaElement.trimStart,
							trimEnd: mediaElement.trimEnd,
							name: mediaElement.name,
						},
					});
				} catch (error) {
					return {
						success: false,
						message: `Failed to replace media through the active Session: ${error instanceof Error ? error.message : String(error)}`,
					};
				}

				return {
					success: true,
					message: `Replaced media of "${element.name}" with asset ${mediaAssetId}.`,
					undoable: true,
					data: {
						elementId: element.id,
						mediaAssetId,
					},
				};
			}

			return {
				success: false,
				message: `Element "${element.name}" (${element.type}) is not a template-clip or replaceable video/image. Use list_replaceable_media to find replaceable elements.`,
			};
		},
	};
}
