import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import { buildGraphicElement } from "@/lib/timeline/element-utils";
import { mediaTime } from "@/lib/wasm";
import type { ParamValues } from "@/lib/params";
import type { ToolContext } from "../tool-context";

const VALID_SHAPES = [
	"rectangle",
	"ellipse",
	"polygon",
	"star",
	"gradient-rectangle",
] as const;

export function createAddGraphicTool(ctx: ToolContext): AgentTool {
	return {
		name: "add_graphic",
		annotations: EDIT_ANNOTATIONS,
		description:
			`Add a graphic shape element to the timeline. Valid shapes: ${VALID_SHAPES.join(", ")}. ` +
			"Time in seconds. Returns the created element ID.",
		parameters: {
			type: "object",
			properties: {
				shape: {
					type: "string",
					enum: [...VALID_SHAPES],
					description: "Graphic shape type",
				},
				startTime: {
					type: "number",
					description: "Start time in seconds (default: playhead position)",
				},
				duration: {
					type: "number",
					description: "Duration in seconds (default: 5)",
				},
				fill: {
					type: "string",
					description: "Fill color hex (e.g. '#FF0000')",
				},
				stroke: {
					type: "string",
					description: "Stroke color hex",
				},
				strokeWidth: {
					type: "number",
					description: "Stroke width (default: 0)",
				},
				positionX: {
					type: "number",
					description: "Horizontal position (0–1, center = 0.5)",
				},
				positionY: {
					type: "number",
					description: "Vertical position (0–1, center = 0.5)",
				},
				scaleX: {
					type: "number",
					description: "Horizontal scale (default: 1)",
				},
				scaleY: {
					type: "number",
					description: "Vertical scale (default: 1)",
				},
				opacity: {
					type: "number",
					description: "Opacity 0–1 (default: 1)",
				},
				name: {
					type: "string",
					description: "Element name (optional)",
				},
			},
			required: ["shape"],
		},
		async execute(args) {
			const shape = args.shape as string;
			if (!VALID_SHAPES.includes(shape as (typeof VALID_SHAPES)[number])) {
				return {
					success: false,
					message: `Invalid shape "${shape}". Valid: ${VALID_SHAPES.join(", ")}`,
				};
			}

			const editor = ctx.editor();
			const startTimeTicks = ctx.convert.toTicks(
				(args.startTime as number) ??
					ctx.convert.toSeconds(editor.playback.getCurrentTime()),
			);
			const durationTicks = args.duration
				? ctx.convert.toTicks(args.duration as number)
				: ctx.convert.toTicks(5);

			const paramOverrides: Record<string, string | number | boolean> = {};
			if (args.fill !== undefined) paramOverrides.fill = args.fill as string;
			if (args.stroke !== undefined)
				paramOverrides.stroke = args.stroke as string;
			if (args.strokeWidth !== undefined)
				paramOverrides.strokeWidth = args.strokeWidth as number;

			const element = buildGraphicElement({
				definitionId: shape,
				name: args.name as string | undefined,
				startTime: mediaTime({ ticks: startTimeTicks }),
				params: paramOverrides as Partial<ParamValues>,
			});

			element.duration = mediaTime({ ticks: durationTicks });

			if (args.positionX !== undefined)
				element.params["transform.positionX"] = args.positionX as number;
			if (args.positionY !== undefined)
				element.params["transform.positionY"] = args.positionY as number;
			if (args.scaleX !== undefined)
				element.params["transform.scaleX"] = args.scaleX as number;
			if (args.scaleY !== undefined)
				element.params["transform.scaleY"] = args.scaleY as number;
			if (args.opacity !== undefined)
				element.params.opacity = args.opacity as number;

			await editor.timeline.insertElement({
				element,
				placement: { mode: "auto", trackType: "graphic" },
			});

			return {
				success: true,
				message: `Added ${shape} graphic at ${ctx.convert.toSeconds(startTimeTicks)}s (${ctx.convert.toSeconds(durationTicks)}s)`,
				undoable: true,
			};
		},
	};
}
