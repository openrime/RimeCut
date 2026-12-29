import type { AgentTool } from "rimeagent";
import type { ToolContext } from "./tool-context";
import {
	domainTool,
	requireElement,
	stringArg as str,
	objectArg as obj,
	enumArg,
	secondsArg,
	booleanArg as bool,
} from "./domain-tool";
import {
	READ_ANNOTATIONS,
	APPROVAL_ANNOTATIONS,
	PLAYBACK_ANNOTATIONS,
} from "./annotations";
import { getElementParams, readElementParamValue } from "@/lib/params/registry";
import { validateParameterValues } from "./parameter-values";
import { effectsRegistry } from "@/lib/effects";
import { masksRegistry } from "@/lib/masks";
import { transitionsRegistry } from "@/lib/transitions";
import { getGraphicDefinition } from "@/lib/graphics";
import { updateMovementRanges, removeMovementRange } from "@/lib/movement";
import type { MovementRangeUpdate } from "@/lib/movement";
import type { TimelineEditElementAction } from "@rimecut/api/headless";

export function createPanelEditTools(ctx: ToolContext): AgentTool[] {
	const ref = (args: Record<string, unknown>) => {
		const { element, track } = requireElement(ctx, args.elementId);
		return { element, trackId: track.id, elementId: element.id };
	};
	return [
		domainTool(
			"get_element_properties",
			"Discover static base properties, native units/ranges/options, masks/effects, movements and text configuration. Read-only; volume is dB and positions are center0 pixels.",
			{ elementId: str },
			["elementId"],
			(args) => {
				const { element } = ref(args);
				return {
					...element,
					properties: getElementParams({ element }).map((param) => ({
						...param,
						value: readElementParamValue({ element, param }),
					})),
				};
			},
			READ_ANNOTATIONS,
		),
		domainTool(
			"edit_clip_effect",
			"Update, enable, disable, remove or reorder an existing clip effect/LUT by its discovered ID. Params are static base values, not keyframes.",
			{
				elementId: str,
				effectId: str,
				action: enumArg("params", "enabled", "remove", "reorder"),
				params: obj,
				enabled: bool,
				effectIds: { type: "array", items: str },
			},
			["elementId", "effectId", "action"],
			async (args) => {
				const { element, ...target } = ref(args);
				const effects = "effects" in element ? (element.effects ?? []) : [];
				const effect = effects.find((entry) => entry.id === args.effectId);
				if (!effect) throw new Error("Effect not found on target element.");
				const input = { ...target, effectId: effect.id };
				if (args.action === "remove")
					await ctx.editor().timeline.removeClipEffect(input);
				else if (args.action === "enabled") {
					if (typeof args.enabled !== "boolean")
						throw new Error("enabled is required.");
					if (effect.enabled !== args.enabled)
						await ctx.editor().timeline.toggleClipEffect(input);
				} else if (args.action === "reorder") {
					const order = args.effectIds as string[];
					if (
						!order ||
						order.length !== effects.length ||
						new Set(order).size !== effects.length ||
						order.some((id) => !effects.some((entry) => entry.id === id))
					)
						throw new Error("effectIds must be a complete unique permutation.");
					const fromIndex = effects.findIndex(
						(entry) => entry.id === effect.id,
					);
					const toIndex = order.indexOf(effect.id);
					const expected = effects.map((entry) => entry.id);
					expected.splice(fromIndex, 1);
					expected.splice(toIndex, 0, effect.id);
					if (expected.some((id, index) => id !== order[index]))
						throw new Error("One reorder moves the specified effect only.");
					await ctx
						.editor()
						.timeline.reorderClipEffects({ ...target, fromIndex, toIndex });
				} else
					await ctx.editor().timeline.updateClipEffectParams({
						...input,
						params: validateParameterValues(
							effectsRegistry.get(effect.type).params,
							args.params,
						),
					});
			},
			undefined,
			true,
		),
		domainTool(
			"edit_mask",
			"Update static mask parameters, invert or remove an existing mask. Discover mask ID first. Numeric mask units follow registry, not display-scaled inspector units.",
			{
				elementId: str,
				maskId: str,
				action: enumArg("params", "inverted", "remove"),
				params: obj,
				inverted: bool,
			},
			["elementId", "maskId", "action"],
			async (args) => {
				const { element, ...target } = ref(args);
				const mask =
					"masks" in element
						? element.masks?.find((entry) => entry.id === args.maskId)
						: null;
				if (!mask) throw new Error("Mask not found.");
				const input = { ...target, maskId: mask.id };
				if (args.action === "remove")
					await ctx.editor().timeline.removeMask(input);
				else if (args.action === "inverted") {
					if (typeof args.inverted !== "boolean")
						throw new Error("inverted is required.");
					if (mask.params.inverted !== args.inverted)
						await ctx.editor().timeline.toggleMaskInverted(input);
				} else
					await ctx.editor().timeline.updateMaskParams({
						...input,
						params: validateParameterValues(
							masksRegistry.get(mask.type).params,
							args.params,
						),
						localTime: ctx.convert.toTicks(0),
					});
			},
			undefined,
			true,
		),
		domainTool(
			"edit_graphic_params",
			"Set registered base shape parameters on an existing graphic.",
			{ elementId: str, params: obj },
			["elementId", "params"],
			async (args) => {
				const { element, ...target } = ref(args);
				if (element.type !== "graphic")
					throw new Error("Target must be a graphic.");
				const params = validateParameterValues(
					getGraphicDefinition({ definitionId: element.definitionId }).params,
					args.params,
				);
				await ctx.editor().timeline.updateElements({
					updates: [
						{
							...target,
							patch: { params: { ...element.params, ...params } },
						},
					],
				});
			},
			undefined,
			true,
		),
		domainTool(
			"set_text_animation",
			"Set a text entrance/exit configuration using the same typed intent as the inspector. Supply config {} to clear; times use ticks (120000 per second).",
			{ elementId: str, config: obj },
			["elementId", "config"],
			async (args) => {
				const { element, ...target } = ref(args);
				if (element.type !== "text") throw new Error("Target must be text.");
				const config = args.config as Record<string, unknown>;
				await ctx.editor().timeline.editElement({
					...target,
					intent: {
						action: "set-text-animation",
						config: Object.keys(config).length ? config : null,
					} as TimelineEditElementAction,
				});
			},
			undefined,
			true,
		),
		domainTool(
			"set_template_text",
			"Override an editable text slot in one template-clip instance, leaving other instances unchanged.",
			{ elementId: str, slotId: str, text: { type: "string" } },
			["elementId", "slotId", "text"],
			async (args) => {
				const { element, ...target } = ref(args);
				if (
					element.type !== "template-clip" ||
					!element.templateMeta.editableTexts.some(
						(slot) => slot.elementId === args.slotId,
					)
				)
					throw new Error("Editable template text slot not found.");
				await ctx.editor().timeline.editElement({
					...target,
					intent: {
						action: "set-template-override",
						targetElementId: args.slotId as string,
						override: { kind: "text", value: args.text as string },
					},
				});
			},
			undefined,
			true,
		),
		domainTool(
			"edit_transition",
			"Change an existing transition type or static params on an exact track/transition target.",
			{ trackId: str, transitionId: str, type: str, params: obj },
			["trackId", "transitionId"],
			async (args) => {
				const track = ctx.resolve.track(args.trackId as string);
				if (track?.type !== "video") throw new Error("Video track not found.");
				const transition = track.transitions?.find(
					(entry) => entry.id === args.transitionId,
				);
				if (!transition) throw new Error("Transition not found.");
				const target = {
					mode: "exact" as const,
					sourceTrackId: track.id,
					transitionId: transition.id,
				};
				if ((args.type !== undefined) === (args.params !== undefined))
					throw new Error(
						"Supply exactly one of type or params per atomic edit.",
					);
				const result =
					args.type !== undefined
						? await ctx.editor().timeline.changeTransitionType({
								target,
								newType: args.type as string,
							})
						: await ctx.editor().timeline.updateTransitionParams({
								target,
								params: validateParameterValues(
									transitionsRegistry.get(transition.type).params,
									args.params,
								),
							});
				if (result.status === "failed") throw new Error(result.error.message);
				return { status: result.status };
			},
			undefined,
			true,
		),
		domainTool(
			"edit_movement",
			"Edit/remove a clip-owned movement range, preserving its channel ownership. Time/duration are local seconds; FOV endpoints must be supplied together.",
			{
				elementId: str,
				movementId: str,
				action: enumArg("update", "remove"),
				startTime: secondsArg,
				duration: secondsArg,
				startFov: { type: "number" },
				endFov: { type: "number" },
			},
			["elementId", "movementId", "action"],
			async (args) => {
				const { element, ...target } = ref(args);
				if (
					element.type !== "video" ||
					!element.movements?.some((range) => range.id === args.movementId)
				)
					throw new Error("Movement range not found.");
				const reference = { ...target, movementId: args.movementId as string };
				if (args.action === "remove")
					return removeMovementRange(reference, ctx.editor());
				if ((args.startFov === undefined) !== (args.endFov === undefined))
					throw new Error("Supply both startFov and endFov.");
				const update: MovementRangeUpdate = {
					...reference,
					patch: {
						...(args.startTime === undefined
							? {}
							: { startTime: ctx.convert.toTicks(args.startTime as number) }),
						...(args.duration === undefined
							? {}
							: { duration: ctx.convert.toTicks(args.duration as number) }),
					},
					...(args.startFov === undefined
						? {}
						: {
								fovEndpoints: {
									start: args.startFov as number,
									end: args.endFov as number,
								},
							}),
				};
				return updateMovementRanges({ updates: [update] }, ctx.editor());
			},
			undefined,
			true,
		),
		domainTool(
			"edit_track",
			"Set a track muted/hidden state or delete a non-main track, through timeline commands. Deletion requires approval.",
			{
				trackId: str,
				action: enumArg("muted", "hidden", "remove"),
				value: bool,
			},
			["trackId", "action"],
			async (args) => {
				const track = ctx.resolve.track(args.trackId as string);
				if (!track) throw new Error("Track not found.");
				if (args.action === "remove") {
					if (track.id === ctx.editor().scenes.getActiveScene().tracks.main.id)
						throw new Error("The main track cannot be removed.");
					return ctx.editor().timeline.removeTrack({ trackId: track.id });
				}
				if (typeof args.value !== "boolean")
					throw new Error("value is required.");
				if (args.action === "muted") {
					if (!("muted" in track)) throw new Error("Track has no audio.");
					if (track.muted !== args.value)
						await ctx.editor().timeline.toggleTrackMute({ trackId: track.id });
				} else {
					if (!("hidden" in track))
						throw new Error("Track has no visual content.");
					if (track.hidden !== args.value)
						await ctx
							.editor()
							.timeline.toggleTrackVisibility({ trackId: track.id });
				}
			},
			APPROVAL_ANNOTATIONS,
			true,
		),
		domainTool(
			"toggle_source_audio",
			"Separate/recover source video audio using the same timeline intent as the toolbar.",
			{ elementId: str },
			["elementId"],
			async (args) => {
				const { element, ...target } = ref(args);
				if (element.type !== "video")
					throw new Error("Target must be a video.");
				await ctx.editor().timeline.toggleSourceAudioSeparation(target);
			},
			undefined,
			true,
		),
		domainTool(
			"manage_scene",
			"List, create, activate, rename, reorder or remove scenes. Main scene protections remain enforced.",
			{
				action: enumArg(
					"list",
					"create",
					"activate",
					"rename",
					"remove",
					"reorder",
				),
				sceneId: str,
				name: str,
				fromIndex: { type: "number", minimum: 0 },
				toIndex: { type: "number", minimum: 0 },
			},
			["action"],
			async (args) => {
				const scenes = ctx.editor().scenes;
				if (args.action === "list")
					return scenes
						.getOrderedScenes()
						.map(({ id, name, isMain }) => ({ id, name, isMain }));
				if (args.action === "create") {
					if (typeof args.name !== "string")
						throw new Error("name is required.");
					return {
						sceneId: await scenes.createScene({
							name: args.name,
							isMain: false,
							activate: true,
						}),
					};
				}
				if (args.action === "reorder") {
					if (
						!Number.isInteger(args.fromIndex) ||
						!Number.isInteger(args.toIndex)
					)
						throw new Error("Integer scene indices are required.");
					return scenes.reorderScenes({
						fromIndex: args.fromIndex as number,
						toIndex: args.toIndex as number,
					});
				}
				if (
					typeof args.sceneId !== "string" ||
					!scenes.getScenes().some((scene) => scene.id === args.sceneId)
				)
					throw new Error("Scene not found.");
				if (args.action === "activate")
					return scenes.switchToScene({ sceneId: args.sceneId });
				if (args.action === "remove")
					return scenes.deleteScene({ sceneId: args.sceneId });
				if (typeof args.name !== "string") throw new Error("name is required.");
				return scenes.renameScene({ sceneId: args.sceneId, name: args.name });
			},
			APPROVAL_ANNOTATIONS,
			(args) =>
				["create", "rename", "reorder", "remove"].includes(String(args.action)),
		),
		domainTool(
			"edit_bookmark",
			"List/add/update/remove a bookmark. Time is timeline seconds and is snapped by the scene manager.",
			{
				action: enumArg("list", "set", "remove"),
				time: secondsArg,
				note: { type: "string" },
				color: str,
				duration: secondsArg,
			},
			["action"],
			async (args) => {
				const editor = ctx.editor();
				if (args.action === "list")
					return editor.scenes.getActiveScene().bookmarks.map((bookmark) => ({
						...bookmark,
						time: ctx.convert.toSeconds(bookmark.time),
					}));
				if (typeof args.time !== "number") throw new Error("time is required.");
				const time = ctx.convert.toTicks(args.time);
				if (args.action === "remove")
					return editor.scenes.removeBookmark({ time });
				if (!editor.scenes.isBookmarked({ time }))
					await editor.scenes.toggleBookmark({ time });
				await editor.scenes.updateBookmark({
					time,
					updates: {
						...(args.note === undefined ? {} : { note: args.note as string }),
						...(args.color === undefined
							? {}
							: { color: args.color as string }),
						...(args.duration === undefined
							? {}
							: { duration: ctx.convert.toTicks(args.duration as number) }),
					},
				});
			},
			undefined,
			(args) => args.action === "set" || args.action === "remove",
		),
		domainTool(
			"control_playback",
			"Play/pause/toggle/step the preview, or inspect playback state. Step uses the project frame rate; it pauses playback first.",
			{
				action: enumArg("play", "pause", "toggle", "step", "status"),
				frames: { type: "number" },
			},
			["action"],
			(args) => {
				const editor = ctx.editor(),
					playback = editor.playback;
				if (args.action === "play") playback.play();
				if (args.action === "pause") playback.pause();
				if (args.action === "toggle") playback.toggle();
				if (args.action === "step") {
					if (!Number.isSafeInteger(args.frames))
						throw new Error("frames must be an integer.");
					playback.pause();
					const fps = editor.project.getActive().settings.fps;
					playback.seek({
						time: ctx.convert.toTicks(
							Math.max(
								0,
								Math.min(
									ctx.convert.toSeconds(editor.timeline.getTotalDuration()),
									ctx.convert.toSeconds(playback.getCurrentTime()) +
										((args.frames as number) * fps.denominator) / fps.numerator,
								),
							),
						),
					});
				}
				return {
					playing: playback.getIsPlaying(),
					time: ctx.convert.toSeconds(playback.getCurrentTime()),
				};
			},
			PLAYBACK_ANNOTATIONS,
		),
	];
}
