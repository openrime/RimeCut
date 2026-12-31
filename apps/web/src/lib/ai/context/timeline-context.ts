import { EditorCore } from "@/core";
import type {
	TimelineTrack,
	TimelineElement,
	SceneTracks,
	VideoTrack,
	TrackTransition,
} from "@/lib/timeline/types";
import { ticksToSeconds } from "./unit-convert";
import { getElementKeyframes } from "@/lib/animation/keyframe-query";
import {
	getChannelEntriesFromData,
	isAnimationStorageKey,
} from "@/lib/animation/channel-data";
import { isMaskableElement, isVisualElement } from "@/lib/timeline";

function t(ticks: number): string {
	return `${ticksToSeconds(ticks).toFixed(2)}s`;
}

function shortId(id: string): string {
	return id.slice(0, 8);
}

function serializeElement(
	el: TimelineElement,
	index: number,
	gpsMediaIds: ReadonlySet<string>,
): string {
	const end = el.startTime + el.duration;
	const tags: string[] = [el.type];
	if ((el.type === "video" || el.type === "image") && el.mediaId) {
		tags.push(`mediaId=${el.mediaId}`);
		if (gpsMediaIds.has(el.mediaId)) tags.push("gps");
	}
	if (
		(el.type === "video" || el.type === "image") &&
		(el as { replaceable?: boolean }).replaceable
	)
		tags.push("replaceable");
	if ((el.type === "video" || el.type === "audio") && el.params.muted)
		tags.push("muted");
	if (el.type === "audio")
		tags.push(`vol=${((el.params.volume as number) ?? 0).toFixed(2)}`);
	if (el.type === "video" && el.params.volume !== undefined)
		tags.push(`vol=${(el.params.volume as number).toFixed(2)}`);
	if (el.type === "text")
		tags.push(`"${((el.params.content as string) ?? "").slice(0, 40)}"`);
	if (el.type === "template-clip") {
		const clip = el as import("@/lib/timeline/types").TemplateClipElement;
		const rCount = clip.templateMeta?.replaceableMedia?.length ?? 0;
		const eCount = clip.templateMeta?.editableTexts?.length ?? 0;
		if (rCount > 0) tags.push(`${rCount} replaceable`);
		if (eCount > 0) tags.push(`${eCount} editable`);
	}
	if (el.trimStart > 0) tags.push(`trimStart=${t(el.trimStart)}`);
	if (el.trimEnd > 0) tags.push(`trimEnd=${t(el.trimEnd)}`);
	if (isMaskableElement(el) && el.masks?.length) {
		tags.push(
			`masks=[${el.masks.map((mask) => `${mask.id}:${mask.type}`).join(",")}]`,
		);
	}
	if (isVisualElement(el) && el.effects?.length) {
		tags.push(
			`effects=[${el.effects.map((effect) => `${effect.id}:${effect.type}`).join(",")}]`,
		);
	}
	const keyframes = getElementKeyframes({ element: el });
	const paths = new Set(keyframes.map((key) => key.propertyPath));
	for (const [path, data] of Object.entries(el.animations ?? {})) {
		if (
			isAnimationStorageKey({ key: path }) &&
			getChannelEntriesFromData({ data }).some(
				([, channel]) => channel.keys.length > 0,
			)
		)
			paths.add(path);
	}
	if (paths.size > 0) {
		tags.push(
			`animation=${paths.size} paths; get_keyframes(elementId=${el.id})`,
		);
	}
	return `    [${index}] "${el.name}" ${t(el.startTime)} ~ ${t(end)} (id: ${shortId(el.id)}, ${tags.join(", ")})`;
}

function serializeTrack(
	track: TimelineTrack,
	label: string,
	gpsMediaIds: ReadonlySet<string>,
): string {
	const header = `  ${label} "${track.name}" (id: ${shortId(track.id)}, ${track.elements.length} elements)`;
	if (track.elements.length === 0) return header;
	const elements = track.elements
		.map((el, i) => serializeElement(el, i, gpsMediaIds))
		.join("\n");
	return `${header}\n${elements}`;
}

function serializeTransitions(transitions: TrackTransition[]): string {
	if (transitions.length === 0) return "";
	const lines = transitions.map((tr, i) => {
		return `    [${i}] "${tr.type}" dur=${t(tr.duration)} (id: ${shortId(tr.id)}, ${shortId(tr.elementAId)} → ${shortId(tr.elementBId)}${tr.enabled ? "" : ", disabled"})`;
	});
	return `    Transitions:\n${lines.join("\n")}`;
}

function serializeVideoTrack(
	track: VideoTrack,
	label: string,
	gpsMediaIds: ReadonlySet<string>,
): string {
	const base = serializeTrack(track, label, gpsMediaIds);
	const transitions = track.transitions ?? [];
	if (transitions.length === 0) return base;
	return `${base}\n${serializeTransitions(transitions)}`;
}

function serializeTracks(
	tracks: SceneTracks,
	gpsMediaIds: ReadonlySet<string>,
): string {
	const sections: string[] = [];

	sections.push(serializeVideoTrack(tracks.main, "Main", gpsMediaIds));

	for (let i = 0; i < tracks.overlay.length; i++) {
		const track = tracks.overlay[i];
		if (track.type === "video") {
			sections.push(
				serializeVideoTrack(track as VideoTrack, `Overlay[${i}]`, gpsMediaIds),
			);
		} else {
			sections.push(serializeTrack(track, `Overlay[${i}]`, gpsMediaIds));
		}
	}

	for (let i = 0; i < tracks.audio.length; i++) {
		sections.push(serializeTrack(tracks.audio[i], `Audio[${i}]`, gpsMediaIds));
	}

	return sections.join("\n");
}

export function buildTimelineContext(): string | null {
	let editor: EditorCore;
	try {
		editor = EditorCore.getInstance();
	} catch {
		return null;
	}

	const scene = editor.scenes.getActiveSceneOrNull();
	if (!scene) return null;

	let settings: {
		fps: unknown;
		canvasSize: { width: number; height: number };
	} | null = null;
	try {
		const project = editor.project.getActive();
		settings = project.settings;
	} catch {
		// no active project
	}

	const gpsMediaIds = new Set<string>();
	try {
		for (const asset of editor.media?.getAssets?.() ?? []) {
			if ((asset.gps as { hasGps?: boolean } | undefined)?.hasGps) {
				gpsMediaIds.add(asset.id);
			}
		}
	} catch {
		// Media manager may be uninitialized in minimal test harnesses.
	}

	const playhead = editor.playback.getCurrentTime();
	const duration = editor.timeline.getTotalDuration();
	const selected = editor.selection.getSelectedElements();

	const lines: string[] = ["## Current Timeline State"];

	if (settings) {
		lines.push(
			`Canvas: ${settings.canvasSize.width}x${settings.canvasSize.height}, FPS: ${settings.fps}`,
		);
	}
	lines.push(`Playhead: ${t(playhead)}, Total Duration: ${t(duration)}`);

	const sceneTags: string[] = [`id: ${shortId(scene.id)}`];
	if (scene.templateMeta) {
		sceneTags.push("template-scene");
		if (scene.templateMeta.templateId)
			sceneTags.push(`templateId: ${scene.templateMeta.templateId}`);
	}
	if (scene.isMain) sceneTags.push("main");
	lines.push(`Scene: "${scene.name}" (${sceneTags.join(", ")})`);

	if (selected.length > 0) {
		const ids = selected.map((s) => `${s.trackId}/${s.elementId}`).join(", ");
		lines.push(`Selected: [${ids}]`);
	}

	lines.push("");
	lines.push("Tracks:");
	lines.push(
		"Animation discovery: list_animatable_properties(elementId); exact IDs/curves: get_keyframes(elementId, propertyPath?). Times use local seconds; transform position uses center0 pixel offsets.",
	);
	lines.push(serializeTracks(scene.tracks, gpsMediaIds));

	return lines.join("\n");
}
