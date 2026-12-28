import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import { VOLUME_DB_MIN, VOLUME_DB_MAX } from "@/lib/timeline/audio-constants";
import type { TimelineElement } from "@/lib/timeline/types";
import type { ToolContext } from "../tool-context";

export function createSetElementVolumeTool(ctx: ToolContext): AgentTool {
	return {
		name: "set_element_volume",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Set audio/video volume in decibels (-60 to +20 dB; 0 dB is unity). Use update_element params.muted for silence.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description: "Element ID (full, 8-char prefix, or name)",
				},
				volume: {
					type: "number",
					description: "Volume in dB (-60 to +20; 0 is unity)",
				},
			},
			required: ["elementId", "volume"],
		},
		async execute(args) {
			const resolved = ctx.resolve.element(args.elementId as string);
			if (!resolved)
				return {
					success: false,
					message: `Element "${args.elementId}" not found. Use get_timeline to see available elements.`,
				};

			if (
				resolved.element.type !== "audio" &&
				resolved.element.type !== "video"
			)
				return {
					success: false,
					message: "Volume requires an audio/video element.",
				};
			if (
				typeof args.volume !== "number" ||
				!Number.isFinite(args.volume) ||
				args.volume < VOLUME_DB_MIN ||
				args.volume > VOLUME_DB_MAX
			)
				return {
					success: false,
					message: "Volume must be finite dB between -60 and +20.",
				};
			const clamped = args.volume;
			await ctx.editor().timeline.updateElements({
				updates: [
					{
						trackId: resolved.track.id,
						elementId: resolved.element.id,
						patch: {
							params: { ...resolved.element.params, volume: clamped },
						} as Partial<TimelineElement>,
					},
				],
			});
			return {
				success: true,
				message: `Set volume of "${resolved.element.name}" to ${clamped} dB`,
				undoable: true,
			};
		},
	};
}
