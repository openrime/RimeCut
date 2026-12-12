import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import { effectsRegistry } from "@/lib/effects";
import { VISUAL_ELEMENT_TYPES } from "@/lib/timeline/types";
import type { ToolContext } from "../tool-context";

export function createAddElementEffectTool(ctx: ToolContext): AgentTool {
	return {
		name: "add_element_effect",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Add an effect directly to an element (not as a standalone effect track element). " +
			"Only visual elements (video, image, text, sticker, graphic) support effects. " +
			"Use list_effects to discover valid effect types.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description: "Element ID (full, 8-char prefix, or name)",
				},
				effectType: {
					type: "string",
					description: "Effect type identifier from list_effects",
				},
				params: {
					type: "object",
					description: "Effect parameter overrides as key-value pairs",
				},
				enabled: {
					type: "boolean",
					description: "Whether the effect is enabled (default: true)",
				},
			},
			required: ["elementId", "effectType"],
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
			if (element.type === "template-clip") {
				return {
					success: false,
					message: `Cannot add effects to a template-clip element. Double-click it to enter the inner scene and add effects to individual elements inside.`,
				};
			}
			if (!(VISUAL_ELEMENT_TYPES as readonly string[]).includes(element.type)) {
				return {
					success: false,
					message: `Element "${element.name}" (${element.type}) does not support effects. Only ${VISUAL_ELEMENT_TYPES.join(", ")} elements do.`,
				};
			}

			const effectType = args.effectType as string;
			if (!effectsRegistry.has(effectType)) {
				const available = effectsRegistry
					.getDiscoverable()
					.map((d) => d.type)
					.join(", ");
				return {
					success: false,
					message: `Unknown effect type "${effectType}". Available: ${available}`,
				};
			}

			const editor = ctx.editor();
			let effectId: string;
			try {
				effectId = await editor.timeline.addClipEffect({
					trackId: resolved.track.id,
					elementId: element.id,
					effectType,
					initialParams: args.params as
						| Record<string, string | number | boolean>
						| undefined,
				});
				if (!effectId)
					return {
						success: false,
						message:
							"The canonical Session no longer contains the target element.",
					};
				if (args.enabled === false)
					await editor.timeline.toggleClipEffect({
						trackId: resolved.track.id,
						elementId: element.id,
						effectId,
					});
			} catch (error) {
				return {
					success: false,
					message: `Failed to add effect through the active Session: ${error instanceof Error ? error.message : String(error)}`,
				};
			}

			return {
				success: true,
				message: `Added "${effectType}" effect to "${element.name}" (effectId: ${effectId})`,
				undoable: true,
				data: { effectId, elementId: element.id },
			};
		},
	};
}
