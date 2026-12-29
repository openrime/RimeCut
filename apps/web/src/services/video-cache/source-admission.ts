import type { CodecTrackAdmission, FrameMeta } from "@rimecut/api/shared";
import {
	CODEC_PAIRING_SAMPLE_FRAMES,
	verifyCodecTrackAdmission,
} from "@rimecut/api/shared";
import type { MediaSource } from "@rimecut/api";
import { ALL_FORMATS, EncodedPacketSink, Input } from "mediabunny";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";

/** Read packet metadata only; native qualification never creates a Web decoder.
 * Count the whole track while retaining only the earliest presentation window,
 * so B-frame decode order does not change the shared camera admission result.
 */
export async function readCodecTrackAdmission(
	sink: Pick<EncodedPacketSink, "packets">,
): Promise<CodecTrackAdmission> {
	let frameCount = 0;
	const head: FrameMeta[] = [];
	for await (const packet of sink.packets(undefined, undefined, {
		metadataOnly: true,
	})) {
		frameCount++;
		const tsUs = packet.microsecondTimestamp;
		if (!Number.isFinite(tsUs))
			throw new Error("PAIRED_INVARIANT degraded: invalid source PTS");
		if (
			head.length < CODEC_PAIRING_SAMPLE_FRAMES ||
			tsUs < head[head.length - 1].tsUs
		) {
			head.push({ tsUs, isKey: packet.type === "key" });
			head.sort((a, b) => a.tsUs - b.tsUs);
			if (head.length > CODEC_PAIRING_SAMPLE_FRAMES) head.pop();
		}
	}
	return { frameCount, head };
}

/** Called once per opened camera owner with its original authorized source. */
export async function validateCodecSource(
	source: MediaSource,
	trackCount: number,
): Promise<void> {
	if (trackCount < 2) return;
	const input = new Input({
		source: mediaInputSourceAdapter.create(source),
		formats: ALL_FORMATS,
	});
	try {
		const tracks = await input.getVideoTracks();
		if (tracks.length < 2)
			throw new Error("PAIRED_INVARIANT degraded: missing camera track");
		const [front, rear] = await Promise.all([
			readCodecTrackAdmission(new EncodedPacketSink(tracks[0])),
			readCodecTrackAdmission(new EncodedPacketSink(tracks[1])),
		]);
		if (verifyCodecTrackAdmission(front, rear) !== "ok")
			throw new Error(
				"PAIRED_INVARIANT degraded: mismatched camera frame counts, PTS or keyframes",
			);
	} finally {
		input.dispose();
	}
}
