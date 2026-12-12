import type { AgentTool } from "rimeagent";
import { RETIME_SPEED_PATH } from "@/lib/animation/retime-channel";
import { getScalarKeyframeContext } from "@/lib/animation/graph-channels";
import { getKeyframeById } from "@/lib/animation/keyframe-query";
import type { ScalarCurveKeyframePatch } from "@/lib/animation/types";
import { mediaTime } from "@/lib/wasm";
import { EDIT_ANNOTATIONS, type HostAgentTool } from "../annotations";
import type { ToolContext } from "../tool-context";
import { persistedKeyframe, validateTarget } from "./keyframe-contract";

export function createUpdateKeyframeCurveTool(ctx: ToolContext): AgentTool {
	const handleSchema = {
		anyOf: [
			{ type: "null" },
			{
				type: "object",
				properties: { dt: { type: "number" }, dv: { type: "number" } },
				required: ["dt", "dv"],
			},
		],
		description:
			"Signed local-second offset dt, native scalar value delta dv; null clears handle. Left dt <= 0, right dt >= 0.",
	};
	const tool: HostAgentTool = {
		name: "update_keyframe_curve",
		hostUndoable: true,
		annotations: EDIT_ANNOTATIONS,
		description:
			"Edit an existing scalar key's segment/tangents through the undoable timeline command. Use exact componentKey and ID from get_keyframes (value for scalar, r/g/b/a for color). Handle dt is signed LOCAL seconds; dv is native scalar delta (linear RGBA for color, rate for speed). Non-null ordinary handles require an adjacent key on that side; null clears a handle. retime.speed translates local offsets to source ticks via the existing mapping; later speed edits can change projected offsets.",
		parameters: {
			type: "object",
			properties: {
				elementId: { type: "string" },
				propertyPath: { type: "string" },
				keyframeId: { type: "string" },
				componentKey: { type: "string" },
				patch: {
					type: "object",
					properties: {
						leftHandle: handleSchema,
						rightHandle: handleSchema,
						segmentToNext: {
							type: "string",
							enum: ["step", "linear", "bezier"],
						},
						tangentMode: {
							type: "string",
							enum: ["auto", "aligned", "broken", "flat"],
						},
					},
				},
			},
			required: [
				"elementId",
				"propertyPath",
				"keyframeId",
				"componentKey",
				"patch",
			],
		},
		async execute(args) {
			const resolved =
				typeof args.elementId === "string"
					? ctx.resolve.element(args.elementId)
					: null;
			if (!resolved) return { success: false, message: "Element not found." };
			const { propertyPath, keyframeId, componentKey } = args;
			if (
				typeof propertyPath !== "string" ||
				typeof keyframeId !== "string" ||
				typeof componentKey !== "string" ||
				!validateTarget(resolved.element, propertyPath)
			)
				return {
					success: false,
					message: "Invalid animation target or scalar component.",
				};
			const scalar = getScalarKeyframeContext({
				element: resolved.element,
				propertyPath,
				componentKey,
				keyframeId,
			});
			const key = getKeyframeById({
				element: resolved.element,
				propertyPath,
				keyframeId,
			});
			if (!scalar || !key)
				return {
					success: false,
					message: "Scalar keyframe/component not found. Use get_keyframes.",
				};
			if (
				!args.patch ||
				typeof args.patch !== "object" ||
				Array.isArray(args.patch)
			)
				return { success: false, message: "patch must be an object." };
			const input = args.patch as Record<string, unknown>;
			const allowed: Record<string, true> = {
				leftHandle: true,
				rightHandle: true,
				segmentToNext: true,
				tangentMode: true,
			};
			if (
				Object.keys(input).length === 0 ||
				Object.keys(input).some((name) => !Object.hasOwn(allowed, name))
			)
				return {
					success: false,
					message: "patch must contain only supported curve fields.",
				};
			const patch: ScalarCurveKeyframePatch = {};
			if (input.segmentToNext !== undefined) {
				if (
					input.segmentToNext !== "step" &&
					input.segmentToNext !== "linear" &&
					input.segmentToNext !== "bezier"
				)
					return { success: false, message: "Invalid segmentToNext." };
				patch.segmentToNext = input.segmentToNext;
			}
			if (input.tangentMode !== undefined) {
				if (
					input.tangentMode !== "auto" &&
					input.tangentMode !== "aligned" &&
					input.tangentMode !== "broken" &&
					input.tangentMode !== "flat"
				)
					return { success: false, message: "Invalid tangentMode." };
				patch.tangentMode = input.tangentMode;
			}
			for (const side of ["leftHandle", "rightHandle"] as const) {
				const handle = input[side];
				if (handle === undefined) continue;
				if (handle === null) {
					patch[side] = null;
					continue;
				}
				if (typeof handle !== "object" || Array.isArray(handle))
					return {
						success: false,
						message: "Handle must be null or {dt, dv}.",
					};
				if (
					propertyPath !== RETIME_SPEED_PATH &&
					(side === "leftHandle" ? !scalar.previousKey : !scalar.nextKey)
				) {
					return {
						success: false,
						message:
							"A non-null curve handle requires an adjacent keyframe on that side.",
					};
				}
				const { dt, dv } = handle as Record<string, unknown>;
				if (
					typeof dt !== "number" ||
					!Number.isFinite(dt) ||
					typeof dv !== "number" ||
					!Number.isFinite(dv) ||
					(side === "leftHandle" ? dt > 0 : dt < 0)
				)
					return {
						success: false,
						message:
							"Handle requires finite signed local-second dt and native-unit dv.",
					};
				const localDelta = ctx.convert.toTicks(dt);
				if (
					!Number.isSafeInteger(localDelta) ||
					!Number.isSafeInteger(key.time + localDelta)
				)
					return {
						success: false,
						message: "Handle time is outside the supported range.",
					};
				const ticks = localDelta;
				if (
					!Number.isSafeInteger(ticks) ||
					!Number.isFinite(scalar.keyframe.value + dv)
				)
					return {
						success: false,
						message: "Handle exceeds the supported finite range.",
					};
				patch[side] = { dt: mediaTime({ ticks }), dv };
			}
			const ref = {
				trackId: resolved.track.id,
				elementId: resolved.element.id,
				propertyPath,
				componentKey,
				keyframeId,
			};
			const edit =
				propertyPath === RETIME_SPEED_PATH
					? {
							kind: "retime" as const,
							action: "curve" as const,
							trackId: ref.trackId,
							elementId: ref.elementId,
							keyframeId,
							patch,
							handleTimeDomain: "clip" as const,
						}
					: {
							kind: "animation" as const,
							action: "curve" as const,
							...ref,
							patch,
						};
			await ctx.editor().timeline.editAnimationIntents({ edits: [edit] });
			const keyframe = persistedKeyframe(ctx, ref);
			return keyframe
				? {
						success: true,
						message: `Updated curve for ${keyframe.id}/${componentKey}.`,
						data: { elementId: ref.elementId, keyframe },
						undoable: true,
					}
				: { success: false, message: "Edited keyframe was not persisted." };
		},
	};
	return tool;
}
