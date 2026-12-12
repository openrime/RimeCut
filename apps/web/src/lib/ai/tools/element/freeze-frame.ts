import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createFreezeFrameTool(ctx: ToolContext): AgentTool {
	return {
		name: "freeze_frame",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Freeze a video frame into a still image on a new adjacent track above the source. The original video and existing clips stay unchanged. Use element ID, 8-char prefix, or name. Time is timeline seconds (defaults to playhead); duration defaults to 5 seconds.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description: "Video element ID (full, 8-char prefix, or name)",
				},
				time: {
					type: "number",
					description: "Timeline time in seconds to freeze (non-negative)",
				},
				duration: {
					type: "number",
					description: "Positive freeze-frame duration in seconds (default: 5)",
				},
			},
			required: ["elementId"],
		},
		async execute(args) {
			const resolved = ctx.resolve.element(args.elementId as string);
			if (!resolved) {
				return {
					success: false,
					message: `Element "${args.elementId}" not found. Use get_timeline to see available elements.`,
				};
			}
			if (resolved.element.type !== "video") {
				return {
					success: false,
					message: "Freeze frame requires a video element.",
				};
			}
			if (
				args.time !== undefined &&
				(typeof args.time !== "number" ||
					!Number.isFinite(args.time) ||
					args.time < 0)
			) {
				return {
					success: false,
					message: "Time must be finite, non-negative seconds.",
				};
			}
			if (
				args.duration !== undefined &&
				(typeof args.duration !== "number" ||
					!Number.isFinite(args.duration) ||
					args.duration <= 0)
			) {
				return {
					success: false,
					message: "Duration must be finite, positive seconds.",
				};
			}
			try {
				const elementId = await ctx.editor().timeline.freezeFrame({
					trackId: resolved.track.id,
					elementId: resolved.element.id,
					...(args.time !== undefined
						? { time: ctx.convert.toTicks(args.time as number) }
						: {}),
					...(args.duration !== undefined
						? { duration: ctx.convert.toTicks(args.duration as number) }
						: {}),
				});
				return {
					success: true,
					message: `Created freeze frame from "${resolved.element.name}"`,
					data: { elementId },
					undoable: true,
				};
			} catch (error) {
				return {
					success: false,
					message:
						error instanceof Error
							? error.message
							: "Failed to create freeze frame.",
				};
			}
		},
	};
}
