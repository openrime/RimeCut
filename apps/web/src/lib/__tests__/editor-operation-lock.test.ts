import { describe, expect, spyOn, test } from "bun:test";
import type { EditorCore } from "@/core";
import { mediaTime, type MediaTime } from "@/lib/wasm";
import { PlaybackManager } from "@/core/managers/playback-manager";
import {
	acquireEditorOperationLock,
	isEditorOperationLocked,
} from "../editor-operation-lock";

describe("editor operation lock", () => {
	test("is reference counted and releases idempotently", () => {
		expect(isEditorOperationLocked()).toBe(false);
		const releaseFirst = acquireEditorOperationLock();
		const releaseSecond = acquireEditorOperationLock();
		expect(isEditorOperationLocked()).toBe(true);
		releaseFirst();
		releaseFirst();
		expect(isEditorOperationLocked()).toBe(true);
		releaseSecond();
		expect(isEditorOperationLocked()).toBe(false);
	});

	test("keeps playback and scrubbing inert while an operation owns the editor", () => {
		const timeline = {
			getTotalDuration: () => 1_000 as MediaTime,
		};
		const manager = new PlaybackManager({
			timeline,
		} as unknown as EditorCore);
		const duration = spyOn(timeline, "getTotalDuration");
		const release = acquireEditorOperationLock();
		try {
			manager.play();
			manager.toggle();
			manager.seek({ time: 500 as MediaTime });
			manager.setScrubbing({ isScrubbing: true });
			expect(manager.getIsPlaying()).toBe(false);
			expect(manager.getCurrentTime()).toBe(mediaTime({ ticks: 0 }));
			expect(duration).not.toHaveBeenCalled();
		} finally {
			release();
		}
		expect(isEditorOperationLocked()).toBe(false);
	});
});
