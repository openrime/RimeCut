import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import { getKeyframeById } from "@/lib/animation/keyframe-query";
import { persistedKeyframe, validateTarget } from "./keyframe-contract";
import type { ToolContext } from "../tool-context";

export function createRemoveKeyframeTool(ctx: ToolContext): AgentTool {
	return {
		name: "remove_keyframe",
		annotations: EDIT_ANNOTATIONS,
		description: "Remove a keyframe from an element animation by keyframe ID",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description: "Element ID (full, 8-char prefix, or name)",
				},
				propertyPath: {
					type: "string",
					description: "Property path (e.g. transform.scaleX)",
				},
				keyframeId: {
					type: "string",
					description: "ID of the keyframe to remove",
				},
			},
			required: ["elementId", "propertyPath", "keyframeId"],
		},
		async execute(args) {
			const resolved =
				typeof args.elementId === "string"
					? ctx.resolve.element(args.elementId)
					: null;
			if (!resolved)
				return {
					success: false,
					message: `Element "${args.elementId}" not found.`,
				};
			const propertyPath = args.propertyPath;
			const keyframeId = args.keyframeId;
			if (
				typeof propertyPath !== "string" ||
				typeof keyframeId !== "string" ||
				!validateTarget(resolved.element, propertyPath) ||
				!getKeyframeById({
					element: resolved.element,
					propertyPath,
					keyframeId,
				})
			) {
				return {
					success: false,
					message:
						"Keyframe does not exist on this target. Use get_keyframes for exact IDs.",
				};
			}

			await ctx.editor().timeline.removeKeyframes({
				keyframes: [
					{
						trackId: resolved.track.id,
						elementId: resolved.element.id,
						propertyPath,
						keyframeId,
					},
				],
			});
			if (
				persistedKeyframe(ctx, {
					elementId: resolved.element.id,
					propertyPath,
					keyframeId,
				})
			) {
				return { success: false, message: "Keyframe was not removed." };
			}
			return {
				success: true,
				message: `Removed keyframe from "${resolved.element.name}" ${args.propertyPath}`,
				undoable: true,
			};
		},
	};
}
