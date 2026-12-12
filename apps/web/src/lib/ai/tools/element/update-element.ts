import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { TimelineElement } from "@/lib/timeline/types";
import type { ToolContext } from "../tool-context";

export function createUpdateElementTool(ctx: ToolContext): AgentTool {
	return {
		name: "update_element",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Update properties of a timeline element: transform (position, scale, rotation), opacity, volume, startTime (seconds), duration (seconds), name. " +
			"Position uses canvas-center pixel offsets (center0): (0,0) = center. Scale 1 = 100%. Rotate in degrees.",
		parameters: {
			type: "object",
			properties: {
				elementId: {
					type: "string",
					description: "Element ID (full, 8-char prefix, or name)",
				},
				transform: {
					type: "object",
					properties: {
						positionX: {
							type: "number",
							description: "X pixel offset from canvas center (0=center)",
						},
						positionY: {
							type: "number",
							description: "Y pixel offset from canvas center (0=center)",
						},
						scaleX: {
							type: "number",
							description: "Horizontal scale (1=100%)",
						},
						scaleY: { type: "number", description: "Vertical scale (1=100%)" },
						rotate: { type: "number", description: "Rotation in degrees" },
					},
				},
				opacity: { type: "number", description: "Opacity 0-1" },
				volume: { type: "number", description: "Volume 0-1" },
				startTime: { type: "number", description: "Start time in seconds" },
				duration: { type: "number", description: "Duration in seconds" },
				name: { type: "string", description: "Display name" },
			},
			required: ["elementId"],
		},
		async execute(args) {
			const resolved = ctx.resolve.element(args.elementId as string);
			if (!resolved)
				return {
					success: false,
					message: `Element "${args.elementId}" not found. Use get_timeline to see available elements.`,
				};

			if (resolved.element.type === "template-clip") {
				return {
					success: false,
					message: `Cannot directly update a template-clip element's internal properties. Use replace_template_media to swap media, modify_template_params to edit text, or double-click it to enter the inner scene.`,
				};
			}

			const { element, track } = resolved;
			const patch: Record<string, unknown> = {};
			const transform = args.transform as
				| {
						positionX?: number;
						positionY?: number;
						scaleX?: number;
						scaleY?: number;
						rotate?: number;
				  }
				| undefined;
			const paramUpdates: Record<string, number | string | boolean> = {};

			if (transform) {
				if (transform.scaleX !== undefined)
					paramUpdates["transform.scaleX"] = transform.scaleX;
				if (transform.scaleY !== undefined)
					paramUpdates["transform.scaleY"] = transform.scaleY;
				if (transform.positionX !== undefined)
					paramUpdates["transform.positionX"] = transform.positionX;
				if (transform.positionY !== undefined)
					paramUpdates["transform.positionY"] = transform.positionY;
				if (transform.rotate !== undefined)
					paramUpdates["transform.rotate"] = transform.rotate;
			}
			if (args.opacity !== undefined)
				paramUpdates.opacity = Math.max(0, Math.min(1, args.opacity as number));
			if (args.volume !== undefined)
				paramUpdates.volume = Math.max(0, Math.min(1, args.volume as number));
			if (Object.keys(paramUpdates).length > 0) {
				patch.params = { ...element.params, ...paramUpdates };
			}
			if (args.startTime !== undefined)
				patch.startTime = ctx.convert.toTicks(
					Math.max(0, args.startTime as number),
				);
			if (args.duration !== undefined)
				patch.duration = ctx.convert.toTicks(
					Math.max(0, args.duration as number),
				);
			if (args.name !== undefined) patch.name = args.name;
			if (Object.keys(patch).length > 0) {
				await ctx.editor().timeline.updateElements({
					updates: [
						{
							trackId: track.id,
							elementId: element.id,
							patch: patch as Partial<TimelineElement>,
						},
					],
				});
			}
			return {
				success: true,
				message: `Updated "${element.name}": ${Object.keys(patch).join(", ")}`,
				undoable: true,
			};
		},
	};
}
