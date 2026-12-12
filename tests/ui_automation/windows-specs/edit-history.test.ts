import {
	FRAME_15,
	TICKS_PER_SECOND,
	mainElements,
	prepareWindowsProject,
	selectTimelineClip,
	seekTimecode,
	waitForSavedProject,
} from "../helpers/windows-history";

async function visibleMediaPropertyText(): Promise<string> {
	return browser.execute(
		() =>
			document
				.querySelector('[data-testid="properties-tab-media"]')
				?.closest(".panel")?.textContent ?? "",
	);
}

describe("Windows packaged editor history", () => {
	beforeEach(async () => {
		await prepareWindowsProject();
	});

	it("imports one-second media and persists one exact timeline span", async () => {
		await selectTimelineClip();
		const project = await waitForSavedProject(
			(value) => mainElements(value).length === 1,
		);
		const [element] = mainElements(project);
		expect(element).toMatchObject({
			type: "video",
			startTime: 0,
			duration: TICKS_PER_SECOND,
			trimStart: 0,
			trimEnd: 0,
			sourceDuration: TICKS_PER_SECOND,
		});
		expect(element?.mediaId).toEqual(expect.any(String));
		expect(project.metadata.duration).toBe(TICKS_PER_SECOND);
		expect(await visibleMediaPropertyText()).toContain("test-video.mp4");
	});

	it("splits at frame 15 into two saved spans and keeps the selected media properties", async () => {
		await selectTimelineClip();
		const initial = await waitForSavedProject(
			(value) => mainElements(value).length === 1,
		);
		const original = mainElements(initial)[0];
		if (!original) throw new Error("initial video span was not saved");
		await seekTimecode("00:00:00:15");
		await $('[aria-label="Split element"]').click();
		const split = await waitForSavedProject(
			(value) => mainElements(value).length === 2,
		);
		const [left, right] = mainElements(split);
		expect(left).toMatchObject({
			id: original.id,
			mediaId: original.mediaId,
			startTime: 0,
			duration: FRAME_15,
			trimStart: 0,
			trimEnd: TICKS_PER_SECOND - FRAME_15,
			sourceDuration: TICKS_PER_SECOND,
		});
		expect(right).toMatchObject({
			mediaId: original.mediaId,
			startTime: FRAME_15,
			duration: TICKS_PER_SECOND - FRAME_15,
			trimStart: FRAME_15,
			trimEnd: 0,
			sourceDuration: TICKS_PER_SECOND,
		});
		expect(right?.id).toEqual(expect.any(String));
		expect(right?.id).not.toBe(left?.id);
		await selectTimelineClip();
		expect(left?.name).toEqual(expect.any(String));
		expect(await visibleMediaPropertyText()).toContain(left?.name ?? "");
	});

	it("deletes with the real keyboard and undo/redo restore exact element fields", async () => {
		await selectTimelineClip();
		const initial = await waitForSavedProject(
			(value) => mainElements(value).length === 1,
		);
		const original = mainElements(initial)[0];
		if (!original) throw new Error("initial video span was not saved");
		const expected = {
			id: original.id,
			mediaId: original.mediaId,
			startTime: original.startTime,
			duration: original.duration,
			trimStart: original.trimStart,
			trimEnd: original.trimEnd,
			sourceDuration: original.sourceDuration,
		};
		await browser.keys("Delete");
		await waitForSavedProject((value) => mainElements(value).length === 0);
		await browser.keys(["Control", "z"]);
		const restored = await waitForSavedProject(
			(value) => mainElements(value).length === 1,
		);
		expect(mainElements(restored)[0]).toMatchObject(expected);
		await browser.keys(["Control", "Shift", "z"]);
		await waitForSavedProject((value) => mainElements(value).length === 0);
	});

	it("clears the redo branch after undo followed by a new split operation", async () => {
		await selectTimelineClip();
		await waitForSavedProject((value) => mainElements(value).length === 1);
		await seekTimecode("00:00:00:15");
		await $('[aria-label="Split element"]').click();
		const firstSplit = await waitForSavedProject(
			(value) => mainElements(value).length === 2,
		);
		const firstIds = mainElements(firstSplit).map((element) => element.id);
		await browser.keys(["Control", "z"]);
		await waitForSavedProject((value) => mainElements(value).length === 1);
		await browser.keys("Escape");
		await seekTimecode("00:00:00:10");
		await selectTimelineClip();
		await $('[aria-label="Split element"]').click();
		const secondSplit = await waitForSavedProject(
			(value) => mainElements(value).length === 2,
		);
		const secondIds = mainElements(secondSplit).map((element) => element.id);
		expect(secondIds).not.toEqual(firstIds);
		await browser.keys(["Control", "Shift", "z"]);
		await browser.keys(["Control", "z"]);
		await waitForSavedProject((value) => mainElements(value).length === 1);
		await browser.keys(["Control", "Shift", "z"]);
		const afterRedo = await waitForSavedProject(
			(value) => mainElements(value).length === 2,
		);
		const [left, right] = mainElements(afterRedo);
		// Session history restores the same generated split identity on redo.
		expect(left).toMatchObject({
			id: secondIds[0],
			startTime: 0,
			duration: 40_000,
			trimStart: 0,
			trimEnd: 80_000,
		});
		expect(right).toMatchObject({
			id: secondIds[1],
			startTime: 40_000,
			duration: 80_000,
			trimStart: 40_000,
			trimEnd: 0,
		});
		expect(right?.mediaId).toBe(left?.mediaId);
		expect(right?.id).not.toBe(left?.id);
	});

	it("autosave refresh preserves edited scene, settings, and selected clip properties", async () => {
		await selectTimelineClip();
		await waitForSavedProject((value) => mainElements(value).length === 1);
		await seekTimecode("00:00:00:15");
		await $('[aria-label="Split element"]').click();
		const beforeRefresh = await waitForSavedProject(
			(value) => mainElements(value).length === 2,
		);
		const beforeElements = mainElements(beforeRefresh).map((element) => ({
			id: element.id,
			mediaId: element.mediaId,
			startTime: element.startTime,
			duration: element.duration,
			trimStart: element.trimStart,
			trimEnd: element.trimEnd,
		}));
		await browser.refresh();
		await browser.waitUntil(
			async () =>
				(await $$('[data-testid="timeline-element"]').getElements()).length ===
				2,
			{ timeout: 30000, timeoutMsg: "refresh did not restore split timeline" },
		);
		await selectTimelineClip();
		const afterRefresh = await waitForSavedProject(
			(value) => mainElements(value).length === 2,
		);
		const afterElements = mainElements(afterRefresh).map((element) => ({
			id: element.id,
			mediaId: element.mediaId,
			startTime: element.startTime,
			duration: element.duration,
			trimStart: element.trimStart,
			trimEnd: element.trimEnd,
		}));
		expect(afterRefresh.currentSceneId).toBe(beforeRefresh.currentSceneId);
		expect(afterRefresh.settings).toEqual(beforeRefresh.settings);
		expect(afterElements).toEqual(beforeElements);
		expect(await visibleMediaPropertyText()).toContain("test-video.mp4");
	});
});
