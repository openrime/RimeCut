import type { EditorCore } from "../../../apps/web/src/core";
import type { TScene } from "../../../apps/web/src/lib/timeline/types";
import {
	addClipToTimeline,
	clearAppState,
	importMedia,
	openNewProject,
	waitForMediaItem,
} from "../helpers/editor";

type EditorWindow = Window & { __rimecutEditor?: EditorCore };

async function createLegacyProjectFile() {
	const error = await browser.executeAsync(
		(done: (error: string | null) => void) => {
			const writeFixture = async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("Missing editor");
				await editor.save.flush();
				const session = editor.getHeadlessSession();
				if (!session) throw new Error("Missing project session");
				const document = await session.snapshot();
				const reference = document.scenes.find(
					(scene) => scene.ownerFeatureId === "rimecut.timeline",
				);
				const scene = (reference?.payload.scenePayload ??
					reference?.payload) as TScene;
				const clip = scene.tracks.main.elements.find(
					(element) => element.type === "video",
				);
				if (!clip || clip.duration <= 0)
					throw new Error("Missing source video");
				// Reproduce the field layout emitted by the last correction-based build.
				const end = Math.round(clip.duration / 2) as typeof clip.duration;
				const start = 0 as typeof clip.duration;
				clip.params["panorama.mode"] = "little-planet";
				clip.params["panorama.fov"] = 100;
				clip.params["panorama.correction"] = 0.2;
				delete clip.params["panorama.distortion"];
				clip.animations = {
					"panorama.fov": {
						keys: [
							{
								id: "old-fov-start",
								time: start,
								value: 100,
								segmentToNext: "linear",
								tangentMode: "flat",
							},
							{
								id: "old-fov-end",
								time: end,
								value: 170,
								segmentToNext: "linear",
								tangentMode: "flat",
							},
						],
					},
					"panorama.correction": {
						keys: [
							{
								id: "old-correction-start",
								time: start,
								value: 0.2,
								segmentToNext: "linear",
								tangentMode: "flat",
							},
							{
								id: "old-correction-end",
								time: end,
								value: 0.8,
								segmentToNext: "linear",
								tangentMode: "flat",
							},
						],
					},
				};
				const media = await Promise.all(
					document.media.map(async (ref) => {
						const asset = editor.media
							.getAssets()
							.find((asset) => asset.id === ref.mediaId);
						if (!asset || asset.source.kind !== "file")
							throw new Error("Expected a portable media file");
						const hash = new Uint8Array(
							await crypto.subtle.digest(
								"SHA-256",
								await asset.source.file.arrayBuffer(),
							),
						);
						const sha256 = Array.from(hash, (byte) =>
							byte.toString(16).padStart(2, "0"),
						).join("");
						return {
							...ref,
							source: {
								kind: "pool",
								version: 1,
								locator: `${document.projectId}/${asset.id}`,
							},
							metadata: {
								...ref.metadata,
								name: asset.name,
								type: asset.type,
								size: asset.size,
								lastModified: asset.lastModified,
								localSourceSha256: sha256,
							},
						};
					}),
				);
				const text = JSON.stringify({
					bundleVersion: 1,
					document: { ...document, media },
				});
				sessionStorage.setItem("rimecut-e2e-legacy-panorama", text);
			};
			void writeFixture().then(
				() => done(null),
				(error) => done(String(error)),
			);
		},
	);
	if (error) throw new Error(error);
}

async function importProject() {
	await browser.url("/projects");
	await browser.waitUntil(
		() =>
			browser.execute(() => {
				if (
					location.pathname !== "/projects" ||
					document.readyState !== "complete"
				)
					return false;
				const input = document.querySelector<HTMLInputElement>(
					'[data-testid="import-project-input"]:enabled',
				);
				if (!input) return false;
				const text = sessionStorage.getItem("rimecut-e2e-legacy-panorama");
				if (!text) return false;
				const transfer = new DataTransfer();
				transfer.items.add(
					new File([text], "issue-85-legacy.rimp", {
						type: "application/json",
					}),
				);
				input.files = transfer.files;
				input.dispatchEvent(new Event("change", { bubbles: true }));
				sessionStorage.removeItem("rimecut-e2e-legacy-panorama");
				return true;
			}),
		{ timeout: 30_000, timeoutMsg: "Could not select the legacy project file" },
	);
	await browser.waitUntil(
		async () => {
			const result = await browser.execute(() => ({
				opened: location.pathname.startsWith("/editor/"),
				error: document.querySelector('[data-sonner-toast][data-type="error"]')
					?.textContent,
			}));
			if (result.error) throw new Error(result.error);
			return result.opened;
		},
		{
			timeout: 30_000,
			timeoutMsg: "Legacy project import did not open the editor",
		},
	);
}

async function readCamera() {
	return browser.execute(() => {
		const editor = (window as EditorWindow).__rimecutEditor;
		const clip = editor?.scenes
			.getActiveSceneOrNull()
			?.tracks.main.elements.find((element) => element.type === "video");
		if (!editor || !clip || !editor.getHeadlessSession()) return null;
		const preview = document
			.querySelector('[data-testid="preview-play-pause"]')
			?.closest(".panel")
			?.querySelector("canvas");
		const canvas = document.createElement("canvas");
		canvas.width = 24;
		canvas.height = 16;
		const ctx = canvas.getContext("2d");
		let imageSignal: number | null = null;
		if (preview?.width && getComputedStyle(preview).opacity === "1" && ctx) {
			ctx.drawImage(preview, 0, 0, 24, 16);
			const pixels = ctx.getImageData(0, 0, 24, 16).data;
			let colorPixels = 0;
			let hash = 0;
			for (let offset = 0; offset < pixels.length; offset += 4) {
				const sum = pixels[offset] + pixels[offset + 1] + pixels[offset + 2];
				if (sum > 36) colorPixels++;
				hash = Math.imul(hash, 31) + sum;
			}
			if (colorPixels > 10) imageSignal = hash;
		}
		return {
			params: clip.params,
			animations: clip.animations,
			imageSignal,
		};
	});
}

describe("Legacy panorama project import", () => {
	it("migrates animated spherical parameters and renders after reopening", async function () {
		this.timeout(120_000);
		await clearAppState();
		await openNewProject();
		await importMedia("test-panoramic.mp4", false);
		await waitForMediaItem();
		await addClipToTimeline();
		await createLegacyProjectFile();
		await importProject();

		await browser.waitUntil(
			async () => {
				const camera = await readCamera();
				return camera != null && camera.imageSignal !== null;
			},
			{
				timeout: 35_000,
				timeoutMsg: "Migrated panorama preview did not present",
			},
		);
		const original = await readCamera();
		expect(original?.params["panorama.fov"]).toBe(100);
		expect(original?.params["panorama.correction"]).toBeUndefined();
		expect(original?.params["panorama.distortion"]).toBeGreaterThan(0);
		expect(original?.animations?.["panorama.fov"]).toBeDefined();
		expect(original?.animations?.["panorama.correction"]).toBeUndefined();
		expect(original?.animations?.["panorama.distortion"]).toBeDefined();

		await browser.execute(() => {
			const editor = (window as EditorWindow).__rimecutEditor;
			const clip = editor?.scenes
				.getActiveSceneOrNull()
				?.tracks.main.elements.find((element) => element.type === "video");
			if (!editor || !clip) throw new Error("Missing migrated video");
			editor.playback.seek({
				time: Math.round(clip.duration / 2) as typeof clip.duration,
			});
		});
		await browser.waitUntil(
			async () => {
				const camera = await readCamera();
				return (
					camera != null &&
					camera.imageSignal !== null &&
					camera.imageSignal !== original?.imageSignal
				);
			},
			{
				timeout: 15_000,
				timeoutMsg: "Seek did not present an animated panorama frame",
			},
		);
		const saveError = await browser.executeAsync(
			(done: (error: string | null) => void) => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) {
					done("Missing migrated editor");
					return;
				}
				void editor.save.flush().then(
					() => done(null),
					(error) => done(String(error)),
				);
			},
		);
		if (saveError) throw new Error(saveError);
		await browser.refresh();
		await browser.waitUntil(
			async () => {
				const camera = await readCamera();
				return camera != null && camera.imageSignal !== null;
			},
			{ timeout: 35_000, timeoutMsg: "Migrated project did not reopen" },
		);
		const reopened = await readCamera();
		expect(reopened?.params).toEqual(original?.params);
		expect(reopened?.animations).toEqual(original?.animations);
	});
});
