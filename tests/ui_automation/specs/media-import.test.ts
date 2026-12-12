import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ALL_FORMATS, BufferSource, Input } from "mediabunny";

import {
	clearAppState,
	openNewProject,
	importMedia,
	waitForMediaItem,
	addClipToTimeline,
} from "../helpers/editor";

describe("Media Import", () => {
	before(async () => {
		await clearAppState();
		await openNewProject();
	});

	it("should import a video file and show it in the media panel", async () => {
		await importMedia("test-video.mp4");
		await waitForMediaItem();

		const items = await $$('[data-testid^="media-item-"]');
		expect(items.length).toBeGreaterThanOrEqual(1);
	});

	it("should add imported media to the timeline", async () => {
		await addClipToTimeline();
		const timelineElements = await $$('[data-testid="timeline-element"]');
		expect(timelineElements.length).toBeGreaterThanOrEqual(1);
	});

	it("should play imported media when its codec is supported", async function () {
		// Import and timeline insertion do not require a decoder. Playback does,
		// so probe the same fixture configuration that the Web pipeline consumes.
		const fixtureRoot = process.env.RIMECUT_E2E_FIXTURES;
		if (!fixtureRoot) throw new Error("RIMECUT_E2E_FIXTURES is not set");
		const input = new Input({
			source: new BufferSource(
				readFileSync(join(fixtureRoot, "test-video.mp4")),
			),
			formats: ALL_FORMATS,
		});
		try {
			const track = await input.getPrimaryVideoTrack();
			const config = await track?.getDecoderConfig();
			if (!config)
				throw new Error("test-video.mp4 has no video decoder config");
			const { description, ...settings } = config;
			const descriptionBytes = description
				? ArrayBuffer.isView(description)
					? new Uint8Array(
							description.buffer,
							description.byteOffset,
							description.byteLength,
						)
					: new Uint8Array(description)
				: null;
			const supported = await browser.execute(
				async (settings, description) => {
					if (typeof VideoDecoder === "undefined") return false;
					return (
						(
							await VideoDecoder.isConfigSupported({
								...settings,
								hardwareAcceleration: "prefer-hardware",
								description: description
									? new Uint8Array(description)
									: undefined,
							})
						).supported === true
					);
				},
				settings,
				descriptionBytes ? Array.from(descriptionBytes) : null,
			);
			if (!supported) {
				console.log(
					`Playback requires decoder support for ${config.codec} (${config.codedWidth}x${config.codedHeight})`,
				);
				this.skip();
				return;
			}
		} finally {
			input.dispose();
		}
		await browser.execute(() => {
			document.body.dataset.e2eRuntimeError = "";
			window.addEventListener("error", (event) => {
				document.body.dataset.e2eRuntimeError =
					event.error instanceof Error ? event.error.message : event.message;
			});
			window.addEventListener("unhandledrejection", (event) => {
				document.body.dataset.e2eRuntimeError =
					event.reason instanceof Error
						? event.reason.message
						: String(event.reason);
			});
		});
		await browser.keys(["Space"]);
		await browser.pause(1000);
		const runtimeError = await browser.execute(
			() => document.body.dataset.e2eRuntimeError,
		);
		expect(runtimeError).toBe("");
	});
});
