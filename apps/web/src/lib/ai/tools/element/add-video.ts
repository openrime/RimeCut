import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { MediaType } from "@/lib/media/types";
import { buildElementFromMedia } from "@/lib/timeline/element-utils";
import type { ToolContext } from "../tool-context";

export function createAddVideoTool(ctx: ToolContext): AgentTool {
	return {
		name: "add_video",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Add a video or image from the media library to the timeline. Time in seconds. Use media asset ID or name.",
		parameters: {
			type: "object",
			properties: {
				mediaId: { type: "string", description: "Media asset ID or name" },
				startTime: {
					type: "number",
					description: "Start time in seconds (default: 0)",
				},
				duration: {
					type: "number",
					description: "Duration in seconds (optional, uses media duration)",
				},
			},
			required: ["mediaId"],
		},
		async execute(args) {
			const editor = ctx.editor();
			const assets = editor.media.getAssets();
			const media = assets.find(
				(a) =>
					a.id === args.mediaId ||
					a.name.toLowerCase().includes((args.mediaId as string).toLowerCase()),
			);
			if (!media)
				return {
					success: false,
					message: `Media "${args.mediaId}" not found. Available: ${assets.map((a) => `"${a.name}" (${a.id.slice(0, 8)})`).join(", ")}`,
				};
			if (media.type !== "video" && media.type !== "image")
				return {
					success: false,
					message: `"${media.name}" is ${media.type}, not video/image. Use add_audio for audio.`,
				};

			const startTimeTicks = ctx.convert.toTicks(
				(args.startTime as number) ?? 0,
			);
			const durationTicks = args.duration
				? ctx.convert.toTicks(args.duration as number)
				: ctx.convert.toTicks(media.duration ?? 5);
			const element = buildElementFromMedia({
				mediaId: media.id,
				mediaType: media.type as MediaType,
				name: media.name,
				duration: durationTicks,
				startTime: startTimeTicks,
			});
			await editor.timeline.insertElement({
				element,
				placement: { mode: "auto", trackType: "video" },
			});
			return {
				success: true,
				message: `Added "${media.name}" at ${ctx.convert.toSeconds(startTimeTicks)}s`,
				undoable: true,
			};
		},
	};
}
