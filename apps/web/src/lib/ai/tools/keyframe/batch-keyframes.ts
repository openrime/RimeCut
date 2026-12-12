import type { AgentTool } from "rimeagent";
import { RETIME_SPEED_PATH } from "@/lib/animation/retime-channel";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";
import {
	keyframeValueSchema,
	persistedKeyframe,
	prepareKeyframe,
} from "./keyframe-contract";
import type { PreparedKeyframe } from "./keyframe-contract";

export function createBatchKeyframesTool(ctx: ToolContext): AgentTool {
	return {
		name: "batch_keyframes",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Validate and upsert multiple keyframes in one undoable command. Time is local seconds; values use native units from list_animatable_properties. Returns per-entry actual persisted IDs or failures. retime.speed must be the only valid write for its element in a batch; otherwise all writes for that element are rejected. Write speed separately, re-query duration, then batch other keys. Other elements remain independent. Invalid entries are skipped, and later ordinary entries win collisions.",
		parameters: {
			type: "object",
			properties: {
				keyframes: {
					type: "array",
					items: {
						type: "object",
						properties: {
							elementId: { type: "string" },
							propertyPath: { type: "string" },
							time: { type: "number", description: "Local seconds" },
							value: keyframeValueSchema,
							interpolation: {
								type: "string",
								enum: ["linear", "hold", "bezier"],
							},
						},
						required: ["elementId", "propertyPath", "time", "value"],
					},
				},
			},
			required: ["keyframes"],
		},
		async execute(args) {
			if (!Array.isArray(args.keyframes) || args.keyframes.length === 0)
				return {
					success: false,
					message: "keyframes must be a nonempty array.",
				};
			const prepared = args.keyframes.map(
				(spec: unknown): PreparedKeyframe =>
					spec && typeof spec === "object" && !Array.isArray(spec)
						? prepareKeyframe(ctx, spec as Record<string, unknown>)
						: { error: "Each keyframe must be an object." },
			);
			const elementWrites = new Map<
				string,
				{ count: number; hasSpeed: boolean }
			>();
			for (const entry of prepared) {
				if (!entry.payload) continue;
				const state = elementWrites.get(entry.payload.elementId) ?? {
					count: 0,
					hasSpeed: false,
				};
				state.count += 1;
				state.hasSpeed ||= entry.payload.propertyPath === RETIME_SPEED_PATH;
				elementWrites.set(entry.payload.elementId, state);
			}
			for (let index = 0; index < prepared.length; index++) {
				const entry = prepared[index];
				if (!entry.payload) continue;
				const state = elementWrites.get(entry.payload.elementId);
				if (state?.hasSpeed && state.count > 1) {
					prepared[index] = {
						error: `Element "${entry.payload.elementId}": retime.speed must be the only valid write for this element in a batch. Write speed separately, then query the new duration before batching other keys.`,
					};
				}
			}
			const writeIds = new Map<string, string>();
			for (const entry of prepared) {
				if (!entry.payload) continue;
				const identity = JSON.stringify([
					entry.payload.elementId,
					entry.payload.propertyPath,
					entry.payload.time,
				]);
				const previousId = writeIds.get(identity);
				if (previousId) entry.payload.keyframeId = previousId;
				else writeIds.set(identity, entry.payload.keyframeId);
			}
			const payload = prepared.flatMap((entry) =>
				entry.payload ? [entry.payload] : [],
			);
			if (payload.length)
				await ctx.editor().timeline.upsertKeyframes({ keyframes: payload });
			const results = prepared.map((entry, index) => {
				if (!entry.payload)
					return { index, success: false, message: entry.error };
				const keyframe = persistedKeyframe(ctx, entry.payload);
				return keyframe
					? {
							index,
							success: true,
							elementId: entry.payload.elementId,
							keyframe,
						}
					: {
							index,
							success: false,
							message:
								"Keyframe was not persisted or was superseded by a later entry.",
						};
			});
			const count = results.filter((entry) => entry.success).length;
			return {
				success: count > 0,
				message: `${count} of ${results.length} keyframe entries persisted; inspect results for skipped or superseded entries.`,
				data: { results },
				...(count > 0 ? { undoable: true } : {}),
			};
		},
	};
}
