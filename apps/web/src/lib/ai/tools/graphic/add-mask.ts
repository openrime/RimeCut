import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { BuiltinMaskType, Mask } from "@/lib/masks/types";
import { buildDefaultMaskInstance } from "@/lib/masks";
import { MASKABLE_ELEMENT_TYPES } from "@/lib/timeline/types";
import type { MaskableElement } from "@/lib/timeline/types";
import type { ToolContext } from "../tool-context";

const VALID_MASK_TYPES: BuiltinMaskType[] = [
	"rectangle",
	"ellipse",
	"heart",
	"diamond",
	"star",
	"cinematic-bars",
	"split",
	"text",
];

export function createAddMaskTool(ctx: ToolContext): AgentTool {
	return {
		name: "add_mask",
		annotations: EDIT_ANNOTATIONS,
		description:
			`Add a mask to an existing element. Valid mask types: ${VALID_MASK_TYPES.join(", ")}. ` +
			"Only video, image, graphic, and effect elements support masks.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description: "Element ID (full, 8-char prefix, or name)",
				},
				maskType: {
					type: "string",
					enum: [...VALID_MASK_TYPES],
					description: "Type of mask to add",
				},
				feather: {
					type: "number",
					description: "Feather amount 0–100 (default: 0)",
				},
				inverted: {
					type: "boolean",
					description: "Invert the mask (default: false)",
				},
				params: {
					type: "object",
					description:
						"Additional mask parameters (e.g. centerX, centerY, width, height, rotation, scale). Values are 0–1 normalized.",
				},
			},
			required: ["elementId", "maskType"],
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
					message: `Cannot add masks to a template-clip element. Double-click it to enter the inner scene and add masks to individual elements inside.`,
				};
			}
			if (
				!(MASKABLE_ELEMENT_TYPES as readonly string[]).includes(element.type)
			) {
				return {
					success: false,
					message: `Element "${element.name}" (${element.type}) does not support masks. Only ${MASKABLE_ELEMENT_TYPES.join(", ")} elements do.`,
				};
			}

			const maskType = args.maskType as BuiltinMaskType;
			if (!VALID_MASK_TYPES.includes(maskType)) {
				return {
					success: false,
					message: `Invalid mask type "${maskType}". Valid: ${VALID_MASK_TYPES.join(", ")}`,
				};
			}

			const mask = buildDefaultMaskInstance({ maskType });

			if (args.feather !== undefined) {
				mask.params.feather = args.feather as number;
			}
			if (args.inverted !== undefined) {
				mask.params.inverted = args.inverted as boolean;
			}

			const extraParams = args.params as Record<string, unknown> | undefined;
			if (extraParams) {
				for (const [key, value] of Object.entries(extraParams)) {
					if (key in mask.params) {
						(mask.params as unknown as Record<string, unknown>)[key] = value;
					}
				}
			}

			const editor = ctx.editor();
			if (!("masks" in element))
				return { success: false, message: "Target element cannot own masks." };
			const maskableElement = element as MaskableElement;
			const masks: Mask[] = [...(maskableElement.masks ?? []), mask];
			try {
				await editor.timeline.updateElements({
					updates: [
						{
							trackId: resolved.track.id,
							elementId: element.id,
							patch: { masks },
						},
					],
				});
			} catch (error) {
				return {
					success: false,
					message: `Failed to add mask through the active Session: ${error instanceof Error ? error.message : String(error)}`,
				};
			}

			return {
				success: true,
				message: `Added ${maskType} mask to "${element.name}" (maskId: ${mask.id})`,
				undoable: true,
				data: { maskId: mask.id, elementId: element.id },
			};
		},
	};
}
