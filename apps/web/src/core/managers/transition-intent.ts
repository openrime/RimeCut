import type {
	ProjectDocument,
	TimelineEditCommand,
	TimelineEditResult,
} from "@rimecut/api/headless";
import type { TransitionRef } from "@/lib/timeline/types";
import { documentScene } from "./element-state-intent";

export type TransitionCommand = Extract<
	TimelineEditCommand,
	{ kind: "timeline.edit-transition" }
>;
export type TransitionTarget = Extract<
	TransitionCommand["payload"],
	{ action: "remove" }
>["target"];
export type TransitionParams = Extract<
	TransitionCommand["payload"],
	{ action: "set-params" }
>["params"];
export type TransitionEditResult = TimelineEditResult | { status: "unchanged" };

/** Only the canonical business precondition is an unchanged UI operation. */
export function isTransitionTypeUnchanged(result: TimelineEditResult): boolean {
	return (
		result.status === "failed" &&
		result.error.code === "project-command-rejected" &&
		result.error.detail?.reason === "payload-invalid" &&
		result.error.message === "transition type unchanged"
	);
}

/** Identity membership is used for selection cleanup, never query resolution. */
export function documentHasTransition(
	document: ProjectDocument,
	sceneId: string,
	ref: TransitionRef,
): boolean {
	const tracks = documentScene(document, sceneId).tracks;
	const track = [tracks.main, ...tracks.overlay].find(
		(track) => track.id === ref.trackId,
	);
	return (
		track?.type === "video" &&
		(track.transitions ?? []).some((entry) => entry.id === ref.transitionId)
	);
}
