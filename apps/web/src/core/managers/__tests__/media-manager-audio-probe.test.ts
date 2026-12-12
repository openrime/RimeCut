import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { EditorCore } from "@/core";
import { ensureAssetAudioMetadata } from "@/lib/media/audio-metadata-probe";
import { markSourceValidated } from "@/lib/media/media-admission";
import type { MediaAsset } from "@/lib/media/types";
import { MediaManager } from "../media-manager";
import { storageService } from "@/services/storage/service";

function fakeEditor(): EditorCore {
	return {
		project: { getActiveOrNull: () => ({ metadata: { id: "proj-probe" } }) },
	} as unknown as EditorCore;
}

function videoAsset(id: string): MediaAsset {
	const source = {
		kind: "file" as const,
		// Garbage bytes: mediabunny cannot find an audio track, so the
		// probe resolves null and the manager must write the sentinel.
		file: new File(["not a real container"], `${id}.mp4`, {
			type: "video/mp4",
		}),
	};
	markSourceValidated(source);
	return {
		id,
		name: `${id}.mp4`,
		type: "video",
		size: source.file.size,
		lastModified: 0,
		source,
	} as MediaAsset;
}

describe("MediaManager audio metadata probe at load", () => {
	beforeEach(() => {
		spyOn(storageService, "loadAllMediaAssets").mockResolvedValue([
			videoAsset("probe-target"),
		]);
	});

	test("unprobeable source defers instead of misreporting no-audio", async () => {
		const manager = new MediaManager(fakeEditor());
		await manager.loadProjectMedia({ projectId: "proj-probe" });

		const visible = manager.getAssets();
		expect(visible).toHaveLength(1);
		const asset = visible[0] as unknown as {
			audio?: { channels: number; sampleRate: number };
		};
		expect(asset.audio).toBeUndefined();

		// Garbage bytes make the real probe REJECT (unreadable container).
		// The manager must not write the "no audio track" sentinel for a
		// probe failure — the gate stays in its transient state and the
		// resource-commit kick retries.
		await expect(
			ensureAssetAudioMetadata(videoAsset("probe-target")),
		).rejects.toThrow();
		await Promise.resolve();
		await Promise.resolve();

		const updated = manager.getAssets()[0] as unknown as {
			audio?: { channels: number; sampleRate: number };
		};
		expect(updated.audio).toBeUndefined();
	});
});
