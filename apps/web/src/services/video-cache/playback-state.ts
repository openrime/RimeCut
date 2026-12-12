import type { PairedProducerState } from "./paired-producer";

export type ProducerPlaybackStateTarget = {
	setState(state: PairedProducerState): void;
};

/** Keep lazily-created producers aligned with the host playback state. */
export function syncProducerPlaybackState({
	producer,
	playbackActive,
}: {
	producer: ProducerPlaybackStateTarget;
	playbackActive: boolean;
}): void {
	producer.setState(playbackActive ? "playing" : "paused");
}
