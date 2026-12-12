import type { AgentTool } from "rimeagent";
import { READ_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";
import { animatableProperties } from "./list-animatable-properties";
import { queryPathKeys, validateTarget } from "./keyframe-contract";

export function createGetKeyframesTool(ctx: ToolContext): AgentTool {
	return {
		name: "get_keyframes",
		annotations: READ_ANNOTATIONS,
		description:
			"Read actual keyframe IDs, local-second times, native values, interpolation, scalar component IDs and curves. Optional path narrows output. Colors retain all component IDs; move/remove use the shared group ID. Handle dt is signed local seconds, including retime.speed (projected from its source-domain curve).",
		parameters: {
			type: "object",
			properties: {
				elementId: { type: "string" },
				propertyPath: { type: "string" },
			},
			required: ["elementId"],
		},
		async execute(args) {
			const resolved =
				typeof args.elementId === "string"
					? ctx.resolve.element(args.elementId)
					: null;
			if (!resolved) return { success: false, message: "Element not found." };
			if (
				args.propertyPath !== undefined &&
				!validateTarget(resolved.element, args.propertyPath)
			)
				return {
					success: false,
					message:
						"Animation target unavailable. Use list_animatable_properties.",
				};
			const paths =
				typeof args.propertyPath === "string"
					? [args.propertyPath]
					: animatableProperties(resolved.element).map(
							(property) => property.propertyPath,
						);
			const keyframes = paths.flatMap((path) =>
				queryPathKeys(resolved.element, path),
			);
			return {
				success: true,
				message: `${keyframes.length} keyframes.`,
				data: { elementId: resolved.element.id, keyframes },
			};
		},
	};
}
