"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { PresentedSourceFrame } from "@/services/renderer/source-frame-observation";

const EMPTY_FRAMES: readonly PresentedSourceFrame[] = [];

/** Frame identity stays current without React updates while subtitles are off. */
export function usePresentedSourceFrames(enabled: boolean) {
	const latestFrames = useRef(EMPTY_FRAMES);
	const publishEnabled = useRef(enabled);
	const [frames, setFrames] = useState(EMPTY_FRAMES);

	useLayoutEffect(() => {
		publishEnabled.current = enabled;
		// Switching subtitles on must show the paused frame before the next paint.
		if (enabled) setFrames(latestFrames.current);
	}, [enabled]);

	const recordPresentedFrames = useCallback(
		(presented: readonly PresentedSourceFrame[]) => {
			latestFrames.current = presented;
			if (publishEnabled.current) setFrames(presented);
		},
		[],
	);

	return { frames, recordPresentedFrames };
}
