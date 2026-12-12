import { expect, test } from "bun:test";
import type { EditorCore } from "@/core";
import { RendererManager } from "../renderer-manager";

function renderer() {
	// These observation/subscription operations never access the editor.
	return new RendererManager({} as EditorCore);
}

test("presented samples update without invalidating editor state", () => {
	const manager = renderer();
	let editorUpdates = 0;
	manager.subscribe(() => editorUpdates++);
	for (let frame = 0; frame < 60; frame++) {
		manager.recordPresentedSourceFrames([
			{
				elementId: "video",
				sourcePtsUs: Math.round((frame * 1_000_000) / 60),
				elementLocalTime: frame * 2_000,
			},
		]);
	}
	expect(manager.getPresentedSourceFrame("video")).toEqual({
		elementId: "video",
		sourcePtsUs: 983_333,
		elementLocalTime: 118_000,
	});
	expect(editorUpdates).toBe(0);
	manager.setDegraded(true);
	expect(editorUpdates).toBe(1);
});

test("presentation observers see current samples and stop after unsubscribe", () => {
	const manager = renderer();
	const observed: Array<number | undefined> = [];
	const unsubscribe = manager.subscribePresentedSourceFrames(() => {
		observed.push(manager.getPresentedSourceFrame("video")?.sourcePtsUs);
	});
	manager.recordPresentedSourceFrames([
		{ elementId: "video", sourcePtsUs: 16_683, elementLocalTime: 2_000 },
	]);
	manager.recordPresentedSourceFrames([]);
	unsubscribe();
	manager.recordPresentedSourceFrames([
		{ elementId: "video", sourcePtsUs: 50_050, elementLocalTime: 6_000 },
	]);
	expect(observed).toEqual([16_683, undefined]);
	expect(manager.getPresentedSourceFrame("video")?.sourcePtsUs).toBe(50_050);
});
