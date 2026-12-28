import type { AgentTool } from "rimeagent";
import type { EditorCore } from "@/core";
import type { ToolContext } from "./tool-context";
import {
	domainTool,
	requireElement,
	stringArg as str,
	enumArg,
} from "./domain-tool";
import { READ_ANNOTATIONS } from "./annotations";
import {
	bakeTrackingFromHostContext,
	clearTrackingFromHostContext,
} from "@/lib/tracking/bake-tracking";
import { featureRegistry } from "@/lib/plugins/registry";

function ids(element: { params: Record<string, unknown> }): string[] {
	const result: string[] = [];
	for (const key of ["tracking.markersList", "tracking.regionsList"]) {
		const raw = element.params[key];
		if (typeof raw !== "string") continue;
		try {
			for (const item of JSON.parse(raw) as Array<{ id?: string }>)
				if (item.id) result.push(item.id);
		} catch {
			/* malformed plugin metadata is reported by the caller */
		}
	}
	return [...new Set(result)];
}

export function createTrackingTools(ctx: ToolContext): AgentTool[] {
	return [
		domainTool(
			"get_tracking_capabilities",
			"List provider-owned tracking algorithms and current marker/region status.",
			{ elementId: str },
			[],
			(args) => {
				const resolved = requireElement(ctx, args.elementId);
				const providers =
					featureRegistry
						.getCapabilityLookup()
						.getAll?.("compute.tracking.track/v1") ?? [];
				return {
					algorithms: providers.flatMap(
						(provider) => provider.menuOptions ?? [],
					),
					markerIds: ids(resolved.element),
					params: resolved.element.params,
				};
			},
			READ_ANNOTATIONS,
		),
		domainTool(
			"bake_tracking",
			"Bake accumulated tracking results for an element into canonical keyframes.",
			{
				elementId: str,
				applyMode: enumArg("position", "scale", "rotation", "all"),
			},
			["elementId", "applyMode"],
			async (args) => {
				const resolved = requireElement(ctx, args.elementId);
				const result = bakeTrackingFromHostContext({
					editor: {
						timeline: {
							upsertKeyframes: (input) => {
								void ctx
									.editor()
									.timeline.upsertKeyframes(
										input as unknown as Parameters<
											EditorCore["timeline"]["upsertKeyframes"]
										>[0],
									);
							},
						},
					},
					trackId: resolved.track.id,
					elementId: resolved.element.id,
					applyMode: args.applyMode as
						| "position"
						| "scale"
						| "rotation"
						| "all",
					markerIds: ids(resolved.element),
				});
				if (result.keyframesWritten === 0)
					throw new Error(result.skipped.join("; "));
				return result;
			},
		),
		domainTool(
			"clear_tracking",
			"Remove tracking overlays, accumulated history and owned keyframes from an element.",
			{ elementId: str },
			["elementId"],
			async (args) => {
				const resolved = requireElement(ctx, args.elementId);
				const result = clearTrackingFromHostContext({
					editor: {
						timeline: {
							removeKeyframes: (
								input: Parameters<EditorCore["timeline"]["removeKeyframes"]>[0],
							) => {
								void ctx.editor().timeline.removeKeyframes(input);
							},
						},
					},
					trackId: resolved.track.id,
					elementId: resolved.element.id,
					animations: resolved.element.animations,
					markerIds: ids(resolved.element),
				});
				await ctx.editor().timeline.updateElements({
					updates: [
						{
							trackId: resolved.track.id,
							elementId: resolved.element.id,
							patch: {
								params: {
									...resolved.element.params,
									"tracking.markersList": "[]",
									"tracking.regionsList": "[]",
									"tracking.markers": 0,
									"tracking.regions": 0,
								},
							},
						},
					],
				});
				return result;
			},
		),
	];
}
