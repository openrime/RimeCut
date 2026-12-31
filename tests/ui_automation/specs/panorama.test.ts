import {
	addClipToTimeline,
	clearAppState,
	clickTimelineClip,
	getTestPlatform,
	importMedia,
	openNewProject,
	waitForMediaItem,
} from "../helpers/editor";

describe("Panorama", () => {
	let platform: string;

	before(async function () {
		platform = getTestPlatform();

		// Native video probing is not part of the Windows dev runtime yet.
		// Keep this fixture-driven suite scoped to packaged Apple probing.
		if (platform !== "macos" && platform !== "ios") {
			return this.skip();
		}

		await clearAppState();
		await openNewProject();
		await importMedia("test-panoramic.mp4");
		await waitForMediaItem();
	});

	beforeEach(function () {
		if (platform !== "macos" && platform !== "ios") this.skip();
	});

	it("should detect panoramic video and show 360 badge", async () => {
		await browser.waitUntil(
			async () =>
				await browser.execute(
					() =>
						document.querySelector('[title="360°"], [title="360° (Raw)"]') !==
						null,
				),
			{
				timeout: 30000,
				timeoutMsg: "360° badge not found after panoramic metadata was loaded",
			},
		);
		const badge = await $('[title="360°"], [title="360° (Raw)"]');
		await badge.waitForExist({
			timeout: 5000,
			timeoutMsg: "360° badge not found",
		});
	});
	it("should add panoramic clip to timeline", async () => {
		await addClipToTimeline();

		const clip = await $('[data-testid="timeline-element"]');
		await expect(clip).toBeExisting();
	});

	it("should show panorama tab in properties when clip is selected", async () => {
		await clickTimelineClip();

		const panoramaTab = await $('[data-testid="properties-tab-panorama"]');
		await panoramaTab.waitForExist({
			timeout: 5000,
			timeoutMsg: "Panorama tab did not appear in properties panel",
		});
	});

	it("should switch panorama mode", async () => {
		const panoramaTab = await $('[data-testid="properties-tab-panorama"]');
		if ((await panoramaTab.getAttribute("aria-pressed")) !== "true") {
			await panoramaTab.click();
		}
		await browser.pause(500);

		// Projection is the second combobox; stitch mode is first.
		const clicked = await browser.execute(() => {
			const trigger = document.querySelectorAll('button[role="combobox"]')[1];
			if (trigger) {
				(trigger as HTMLElement).click();
				return true;
			}
			return false;
		});

		if (!clicked) {
			throw new Error("Panorama mode combobox not found");
		}

		await browser.pause(300);

		// Click the second option (Little Planet is typically the second mode)
		const selected = await browser.execute(() => {
			const items = document.querySelectorAll('[role="option"]');
			if (items.length >= 2) {
				(items[1] as HTMLElement).click();
				return true;
			}
			return false;
		});

		if (!selected) {
			throw new Error("Mode option not found in dropdown");
		}

		await browser.pause(500);
	});
});
