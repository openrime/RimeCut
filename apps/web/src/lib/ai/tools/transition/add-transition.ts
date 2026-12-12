import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";
import { resolveTransitionType } from "./helpers";
import { roundMediaTime } from "@/lib/wasm";
import type { TransitionEditResult } from "@/core/managers/transition-intent";

export function createAddTransitionTool(ctx: ToolContext): AgentTool {
	return {
		name: "add_transition",
		annotations: EDIT_ANNOTATIONS,
		description:
			'Add a transition effect between two clips. Supports fuzzy type matching: use display name ("Burn"), ' +
			'type key ("transition-burn"), or keyword. Explicit elementAId/elementBId append on their video track. ' +
			"If both are omitted, auto-detect an adjacent pair from the current selection or playhead position.",
		parameters: {
			type: "object",
			properties: {
				transitionType: {
					type: "string",
					description:
						'Transition type — display name (e.g. "Burn"), type key (e.g. "transition-burn"), or keyword',
				},
				duration: {
					type: "number",
					description: "Duration in seconds (default: 1.0)",
				},
				elementAId: {
					type: "string",
					description: "First element ID (optional — auto-detects if omitted)",
				},
				elementBId: {
					type: "string",
					description: "Second element ID (optional — auto-detects if omitted)",
				},
			},
			required: ["transitionType"],
		},
		async execute(args) {
			const resolved = resolveTransitionType(args.transitionType as string);
			if (!resolved) {
				return {
					success: false,
					message: `Unknown transition "${args.transitionType}". Use list_transitions to see available types.`,
				};
			}

			const durationTicks = ctx.convert.toTicks(
				(args.duration as number) ?? 1.0,
			);
			if (durationTicks <= 0)
				return { success: false, message: "duration must be positive" };
			const editor = ctx.editor();
			if (Boolean(args.elementAId) !== Boolean(args.elementBId))
				return {
					success: false,
					message:
						"Provide both elementAId and elementBId, or omit both for automatic targeting.",
				};
			let result: TransitionEditResult;
			if (args.elementAId && args.elementBId) {
				const a = ctx.resolve.element(args.elementAId as string);
				const b = ctx.resolve.element(args.elementBId as string);
				if (!a)
					return {
						success: false,
						message: `Element A "${args.elementAId}" not found.`,
					};
				if (!b)
					return {
						success: false,
						message: `Element B "${args.elementBId}" not found.`,
					};
				if (a.track.id !== b.track.id)
					return {
						success: false,
						message: "Elements must be on the same video track.",
					};
				result = await editor.timeline.addTransition({
					sourceTrackId: a.track.id,
					elementAId: a.element.id,
					elementBId: b.element.id,
					transitionType: resolved.type,
					duration: durationTicks,
				});
			} else {
				result = await editor.timeline.applyTransition({
					transitionType: resolved.type,
					duration: durationTicks,
					selection: editor.selection.getSelectedElements(),
					playheadTime: roundMediaTime({
						time: editor.playback.getCurrentTime(),
					}),
					existingPolicy: "reject-different",
				});
			}
			if (result.status === "unchanged")
				return {
					success: true,
					message: `"${resolved.name}" already applied at this cut point.`,
				};
			if (result.status === "failed")
				return {
					success: false,
					message:
						result.error.message === "transition pair not found"
							? "No adjacent clip pair found. Select a clip or position the playhead between clips on a video track with 2+ clips."
							: result.error.message === "transition already exists"
								? "A different transition already exists at this cut point. Use remove_transition first, or apply a different type via the UI."
								: result.error.message,
				};
			return {
				success: true,
				message: `Added "${resolved.name}" transition (${(args.duration as number) ?? 1.0}s)`,
				undoable: true,
			};
		},
	};
}
