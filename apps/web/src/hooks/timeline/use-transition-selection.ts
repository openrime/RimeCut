import { useCallback } from "react";
import { useEditor } from "@/hooks/use-editor";
import type { TransitionRef } from "@/lib/timeline/types";

export function useTransitionSelection() {
	const editor = useEditor();
	const selectedTransition = useEditor((e) =>
		e.selection.getSelectedTransition(),
	);

	const isTransitionSelected = useCallback(
		({ trackId, transitionId }: TransitionRef) =>
			selectedTransition?.trackId === trackId &&
			selectedTransition?.transitionId === transitionId,
		[selectedTransition],
	);

	const selectTransition = useCallback(
		({ trackId, transitionId }: TransitionRef) => {
			editor.selection.setSelectedTransition({
				transition: { trackId, transitionId },
			});
		},
		[editor],
	);

	return { selectedTransition, isTransitionSelected, selectTransition };
}
