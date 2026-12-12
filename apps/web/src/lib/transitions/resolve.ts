import type {
	ImageElement,
	TemplateClipElement,
	TrackTransition,
	VideoElement,
	VideoTrack,
} from "@/lib/timeline/types";
import type { MediaTime } from "@/lib/wasm";
import { addMediaTime, subMediaTime } from "@/lib/wasm";
type TransitionElement = VideoElement | ImageElement | TemplateClipElement;

export interface ResolvedTransition {
	transition: TrackTransition;
	startTime: MediaTime;
	endTime: MediaTime;
	progress: number;
	elementA: TransitionElement;
	elementB: TransitionElement;
}

export function resolveTransitionsAtTime({
	track,
	time,
}: {
	track: VideoTrack;
	time: MediaTime;
}): ResolvedTransition[] {
	const transitions = track.transitions;
	if (!transitions || transitions.length === 0) {
		return [];
	}

	const elementsById = new Map(
		track.elements
			.filter(
				(el): el is TransitionElement =>
					el.type === "video" ||
					el.type === "image" ||
					el.type === "template-clip",
			)
			.map((el) => [el.id, el]),
	);

	const resolved: ResolvedTransition[] = [];

	for (const transition of transitions) {
		if (!transition.enabled) {
			continue;
		}

		const elementA = elementsById.get(transition.elementAId);
		const elementB = elementsById.get(transition.elementBId);
		if (!elementA || !elementB) {
			continue;
		}

		const elementAEnd = addMediaTime({
			a: elementA.startTime,
			b: elementA.duration,
		});
		const transitionDuration = transition.duration as unknown as MediaTime;
		const transitionStart = subMediaTime({
			a: elementAEnd,
			b: transitionDuration,
		});
		const transitionEnd = elementAEnd;

		if (time < transitionStart || time > transitionEnd) {
			continue;
		}

		const elapsed = subMediaTime({ a: time, b: transitionStart });
		const totalDuration = subMediaTime({
			a: transitionEnd,
			b: transitionStart,
		});
		const progress =
			(totalDuration as unknown as number) > 0
				? (elapsed as unknown as number) / (totalDuration as unknown as number)
				: 0;

		resolved.push({
			transition,
			startTime: transitionStart,
			endTime: transitionEnd,
			progress: Math.max(0, Math.min(1, progress)),
			elementA,
			elementB,
		});
	}

	return resolved;
}
