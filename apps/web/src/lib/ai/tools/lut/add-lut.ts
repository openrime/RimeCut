import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import { LUT_CATALOG } from "@/lib/luts/catalog";
import { buildEffectElement } from "@/lib/timeline/element-utils";
import { mediaTime } from "@/lib/wasm";
import type { ToolContext } from "../tool-context";

export function createAddLutTool(ctx: ToolContext): AgentTool {
	return {
		name: "add_lut",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Add a LUT (color grading) effect to the timeline. Use list_luts first to discover valid LUT names. This adds an effect-lut element with the specified LUT file. Time in seconds.",
		parameters: {
			type: "object",
			properties: {
				lutName: {
					type: "string",
					description: "LUT name (exact or partial match)",
				},
				startTime: {
					type: "number",
					description: "Start time in seconds (default: playhead position)",
				},
				duration: {
					type: "number",
					description: "Duration in seconds (default: 5)",
				},
				intensity: {
					type: "number",
					description: "LUT intensity 0.0-1.0 (default: 1.0)",
				},
			},
			required: ["lutName"],
		},
		async execute(args) {
			const query = (args.lutName as string).toLowerCase();
			const lut =
				LUT_CATALOG.find((l) => l.name.toLowerCase() === query) ??
				LUT_CATALOG.find((l) => l.name.toLowerCase().includes(query));
			if (!lut)
				return {
					success: false,
					message: `LUT "${args.lutName}" not found. Use list_luts to see available LUTs.`,
				};

			const editor = ctx.editor();
			const startTimeTicks = ctx.convert.toTicks(
				(args.startTime as number) ??
					ctx.convert.toSeconds(editor.playback.getCurrentTime()),
			);
			const durationTicks = args.duration
				? ctx.convert.toTicks(args.duration as number)
				: ctx.convert.toTicks(5);
			const intensity = Math.max(
				0,
				Math.min(1, (args.intensity as number) ?? 1.0),
			);

			const element = buildEffectElement({
				effectType: "effect-lut",
				startTime: mediaTime({ ticks: startTimeTicks }),
				duration: mediaTime({ ticks: durationTicks }),
			});
			element.params = { lutFile: lut.path, intensity };
			element.name = lut.name;

			await editor.timeline.insertElement({
				element,
				placement: { mode: "auto", trackType: "effect" },
			});
			return {
				success: true,
				message: `Added LUT "${lut.name}" at ${ctx.convert.toSeconds(startTimeTicks)}s (${ctx.convert.toSeconds(durationTicks)}s, intensity: ${intensity})`,
				undoable: true,
			};
		},
	};
}
