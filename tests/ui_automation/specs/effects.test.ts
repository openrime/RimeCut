import {
	clearAppState,
	openNewProject,
	importMedia,
	waitForMediaItem,
	addClipToTimeline,
	clickTimelineClip,
	clickTestId,
	ensureAssetsSheet,
	ensurePropertiesSheet,
	getTestPlatform,
} from "../helpers/editor";

describe("Effects", () => {
	before(async () => {
		await clearAppState();
		await openNewProject();
		await importMedia("test-video.mp4");
		await waitForMediaItem();
		await addClipToTimeline();
		await clickTimelineClip();
	});

	it("should show effects in the effects tab", async () => {
		await ensureAssetsSheet();
		await clickTestId("assets-tab-effects", 10000);
		await browser.pause(500);

		const addButtonsCount =
			getTestPlatform() === "android"
				? await browser.execute(
						() =>
							document.querySelectorAll('[data-testid="add-to-timeline"]')
								.length,
					)
				: (await $$('[data-testid="add-to-timeline"]')).length;
		expect(addButtonsCount).toBeGreaterThanOrEqual(1);
	});

	it("should add an effect to the selected clip", async () => {
		await browser.execute(() => {
			const btn = document.querySelector(
				'[data-testid="add-to-timeline"]',
			) as HTMLElement | null;
			if (btn) {
				btn.dispatchEvent(
					new MouseEvent("click", {
						bubbles: true,
						cancelable: true,
						view: window,
					}),
				);
			}
		});
		await browser.pause(1000);

		await ensurePropertiesSheet();
		await clickTestId("properties-tab-effects", 10000);
		await browser.pause(500);

		if (getTestPlatform() === "android") {
			await browser.waitUntil(
				() =>
					browser.execute(
						() => document.querySelector('[aria-label*="Toggle"]') !== null,
					),
				{ timeout: 10000, timeoutMsg: "toggle button not found" },
			);
		} else {
			const toggleBtn = await $('[aria-label*="Toggle"]');
			await expect(toggleBtn).toBeExisting();
		}
	});

	it("should remove an effect from the clip", async () => {
		if (getTestPlatform() === "android") {
			await browser.execute(() => {
				const btn = document.querySelector(
					'[aria-label*="Remove"]',
				) as HTMLElement | null;
				btn?.click();
			});
			await browser.pause(500);
		} else {
			const removeBtn = await $('[aria-label*="Remove"]');
			if (await removeBtn.isExisting()) {
				await removeBtn.click();
				await browser.pause(500);
			}
		}

		const remainingTogglesCount =
			getTestPlatform() === "android"
				? await browser.execute(
						() => document.querySelectorAll('[aria-label*="Toggle"]').length,
					)
				: (await $$('[aria-label*="Toggle"]')).length;
		expect(remainingTogglesCount).toBe(0);
	});
});
