import { useEffect, useState } from "react";
import { usePluginHost } from "./host-context";

/**
 * Reactive playhead time in ticks. Fires on:
 * - explicit seeks (`playback.onSeek`) — always
 * - per-frame updates (`playback.onUpdate`) — during transport playback
 *
 * Use this in plugin tabs that must reflect animation-channel values in real
 * time (e.g. a read-only display bound to interpolated params during play).
 * Cheap to call — subscriptions are shared through the host and state lives
 * in a single `useState`.
 */
export function usePlayheadTicks(): number {
	const { editor } = usePluginHost();
	const [ticks, setTicks] = useState(() => editor.playback.getCurrentTime());

	useEffect(() => {
		const unsubscribeUpdate = editor.playback.onUpdate(setTicks);
		const unsubscribeSeek = editor.playback.onSeek(setTicks);
		return () => {
			unsubscribeUpdate();
			unsubscribeSeek();
		};
	}, [editor.playback]);

	return ticks;
}
