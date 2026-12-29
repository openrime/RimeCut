import type { AgentTool } from "rimeagent";
import { mediaTime } from "@/lib/wasm";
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
	releaseTrackingHistory,
} from "@/lib/tracking/bake-tracking";
import { featureRegistry } from "@/lib/plugins/registry";
import { resolvePanoramaSourceModel } from "@/lib/tracking/panorama-source-model";
import { resolvePanoramicMetadata } from "@rimecut/plugin-panorama/runtime";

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
				const editor = ctx.editor();
				if (resolved.element.type !== "video")
					throw new Error("Tracking requires a video.");
				const mediaId = resolved.element.mediaId;
				const asset = editor.media
					.getAssets()
					.find((entry) => entry.id === mediaId);
				const panorama =
					asset && resolvePanoramicMetadata(asset)
						? {
								panoramaSourceModel: resolvePanoramaSourceModel(asset),
								panoramaElement: resolved.element,
							}
						: {};
				let planned:
					| Parameters<
							Parameters<
								typeof bakeTrackingFromHostContext
							>[0]["editor"]["timeline"]["upsertKeyframes"]
					  >[0]
					| undefined;
				const result = bakeTrackingFromHostContext({
					editor: {
						timeline: {
							upsertKeyframes: (input) => {
								planned = input;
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
					...panorama,
				});
				if (result.keyframesWritten === 0)
					throw new Error(result.skipped.join("; "));
				if (planned)
					await editor.timeline.upsertKeyframes({
						keyframes: planned.keyframes.map((key) => ({
							...key,
							time: mediaTime({ ticks: key.time }),
							interpolation: "linear" as const,
						})),
					});
				return result;
			},
			undefined,
			true,
		),
		domainTool(
			"clear_tracking",
			"Remove tracking overlays, accumulated history and owned keyframes from an element.",
			{ elementId: str },
			["elementId"],
			async (args) => {
				const resolved = requireElement(ctx, args.elementId);
				const editor = ctx.editor();
				let planned:
					| Parameters<
							Parameters<
								typeof clearTrackingFromHostContext
							>[0]["editor"]["timeline"]["removeKeyframes"]
					  >[0]
					| undefined;
				const result = clearTrackingFromHostContext({
					editor: {
						timeline: {
							removeKeyframes: (input) => {
								planned = input;
							},
						},
					},
					trackId: resolved.track.id,
					elementId: resolved.element.id,
					animations: resolved.element.animations,
					markerIds: ids(resolved.element),
					retainRuntimeHistory: true,
				});
				if (planned) await editor.timeline.removeKeyframes(planned);
				await editor.timeline.updateElements({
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
				releaseTrackingHistory(resolved.element.id, ids(resolved.element));
				return result;
			},
			undefined,
			true,
		),
	];
}
