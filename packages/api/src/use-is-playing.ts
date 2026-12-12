import { useEffect, useState } from "react";
import { usePluginHost } from "./host-context";

/**
 * Reactive `playback.getIsPlaying()`. Fires on every play/pause flip through
 * `playback.subscribe` (which the host's `PlaybackManager.notify` calls on
 * transport state changes — not per-frame).
 *
 * Plugin tabs use this to keep authoring UI locked while the transport is
 * running. A one-shot `getIsPlaying()` read in a component body is stale
 * across pause↔play transitions because the host does not re-render plugin
 * subtrees on transport flips; this hook wires the missing subscription.
 */
export function useIsPlaying(): boolean {
	const { editor } = usePluginHost();
	const [isPlaying, setIsPlaying] = useState(() =>
		editor.playback.getIsPlaying(),
	);

	useEffect(() => {
		return editor.playback.subscribe(() => {
			setIsPlaying(editor.playback.getIsPlaying());
		});
	}, [editor.playback]);

	return isPlaying;
}
