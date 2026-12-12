import type { AgentTool } from "rimeagent";
import {
	getKeyframeAtTime,
	getKeyframeById,
} from "@/lib/animation/keyframe-query";
import { RETIME_SPEED_PATH } from "@/lib/animation/retime-channel";
import { EDIT_ANNOTATIONS, type HostAgentTool } from "../annotations";
import type { ToolContext } from "../tool-context";
import {
	localTime,
	persistedKeyframe,
	validateTarget,
} from "./keyframe-contract";

export function createMoveKeyframeTool(ctx: ToolContext): AgentTool {
	const tool: HostAgentTool = {
		name: "move_keyframe",
		hostUndoable: true,
		annotations: EDIT_ANNOTATIONS,
		description:
			"Move an existing keyframe/group ID to local seconds through the undoable timeline command. Colors move their shared-time group. retime.speed preserves source-domain semantics and may change duration; returns actual projected time.",
		parameters: {
			type: "object",
			properties: {
				elementId: { type: "string" },
				propertyPath: { type: "string" },
				keyframeId: { type: "string" },
				time: { type: "number", description: "New local seconds" },
			},
			required: ["elementId", "propertyPath", "keyframeId", "time"],
		},
		async execute(args) {
			const resolved =
				typeof args.elementId === "string"
					? ctx.resolve.element(args.elementId)
					: null;
			if (!resolved) return { success: false, message: "Element not found." };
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
			)
				return {
					success: false,
					message: "Keyframe not found on this target. Use get_keyframes.",
				};
			const time = localTime(ctx, resolved.element, args.time);
			if (time === null)
				return {
					success: false,
					message:
						"Time must be finite local seconds within the element duration.",
				};
			const destination = getKeyframeAtTime({
				element: resolved.element,
				propertyPath,
				time,
			});
			if (
				propertyPath !== RETIME_SPEED_PATH &&
				destination &&
				destination.id !== keyframeId &&
				getKeyframeById({ element: resolved.element, propertyPath, keyframeId })
					?.time !== time
			) {
				return {
					success: false,
					message:
						"Destination already contains a keyframe. Remove it explicitly or choose another time.",
				};
			}
			const ref = {
				trackId: resolved.track.id,
				elementId: resolved.element.id,
				propertyPath,
				keyframeId,
			};
			await ctx.editor().timeline.retimeKeyframe({ ...ref, time });
			const keyframe = persistedKeyframe(ctx, ref);
			return keyframe
				? {
						success: true,
						message: `Moved keyframe ${keyframe.id}.`,
						data: { elementId: ref.elementId, keyframe },
						undoable: true,
					}
				: { success: false, message: "Moved keyframe was not persisted." };
		},
	};
	return tool;
}
