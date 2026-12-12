import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createMoveElementTool(ctx: ToolContext): AgentTool {
	return {
		name: "move_element",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Move an element to a new time position or a different track. Time in seconds.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description: "Element ID (full, 8-char prefix, or name)",
				},
				startTime: { type: "number", description: "New start time in seconds" },
				targetTrackId: {
					type: "string",
					description:
						"Target track ID or name (optional, keeps current track if omitted)",
				},
			},
			required: ["elementId", "startTime"],
		},
		async execute(args) {
			const resolved = ctx.resolve.element(args.elementId as string);
			if (!resolved)
				return {
					success: false,
					message: `Element "${args.elementId}" not found. Use get_timeline to see available elements.`,
				};

			const newStartTicks = ctx.convert.toTicks(args.startTime as number);
			if (newStartTicks < 0)
				return { success: false, message: "startTime cannot be negative" };

			const sourceTrack = resolved.track;
			let targetTrackId = sourceTrack.id;
			if (args.targetTrackId) {
				const target = ctx.resolve.track(args.targetTrackId as string);
				if (!target)
					return {
						success: false,
						message: `Target track "${args.targetTrackId}" not found`,
					};
				targetTrackId = target.id;
			}

			const targetTrack =
				targetTrackId === sourceTrack.id
					? sourceTrack
					: ctx.editor().timeline.getTrackById({ trackId: targetTrackId });
			if (targetTrack) {
				const overlap = ctx.detect.overlap(
					targetTrack,
					resolved.element.id,
					newStartTicks,
					resolved.element.duration,
				);
				if (overlap) {
					return {
						success: false,
						message: `Would overlap with "${overlap.name}" (${ctx.convert.toSeconds(overlap.startTime)}s ~ ${ctx.convert.toSeconds(overlap.startTime + overlap.duration)}s). Suggested: ${ctx.convert.toSeconds(overlap.suggestedTime)}s`,
						data: {
							suggestedStartTime: ctx.convert.toSeconds(overlap.suggestedTime),
						},
					};
				}
			}

			await ctx.editor().timeline.moveElements({
				moves: [
					{
						elementId: resolved.element.id,
						sourceTrackId: sourceTrack.id,
						targetTrackId,
						newStartTime: newStartTicks,
					},
				],
			});
			return {
				success: true,
				message: `Moved "${resolved.element.name}" to ${args.startTime}s`,
				undoable: true,
			};
		},
	};
}
