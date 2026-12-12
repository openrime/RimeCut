import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";
import {
	keyframeValueSchema,
	persistedKeyframe,
	prepareKeyframe,
} from "./keyframe-contract";

export function createUpsertKeyframeTool(ctx: ToolContext): AgentTool {
	return {
		name: "upsert_keyframe",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Add or update an animation keyframe. Discover valid paths and native units with list_animatable_properties. Time is local seconds. Returns persisted IDs, including every color component; retime.speed returns its actual projected local time.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description: "Element ID, unique prefix, or name",
				},
				propertyPath: {
					type: "string",
					description: "Path from list_animatable_properties",
				},
				time: {
					type: "number",
					description: "Local seconds, 0 through element duration",
				},
				value: keyframeValueSchema,
				interpolation: { type: "string", enum: ["linear", "hold", "bezier"] },
			},
			required: ["elementId", "propertyPath", "time", "value"],
		},
		async execute(args) {
			const prepared = prepareKeyframe(ctx, args);
			if (!prepared.payload) return { success: false, message: prepared.error };
			await ctx
				.editor()
				.timeline.upsertKeyframes({ keyframes: [prepared.payload] });
			const keyframe = persistedKeyframe(ctx, prepared.payload);
			if (!keyframe)
				return {
					success: false,
					message:
						"Keyframe was not persisted. Query get_keyframes before retrying.",
				};
			return {
				success: true,
				message: `Keyframe ${keyframe.id} set on ${prepared.payload.propertyPath}.`,
				data: { elementId: prepared.payload.elementId, keyframe },
				undoable: true,
			};
		},
	};
}
