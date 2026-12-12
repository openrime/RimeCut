import { readFileSync } from "node:fs";

import {
	clearAppState,
	openNewProject,
	importMedia,
	waitForMediaItem,
	addClipToTimeline,
	getTestPlatform,
	suppressDownloadDialog,
	clickTestId,
} from "../helpers/editor";

interface ExportColorSample {
	red: number;
	green: number;
	blue: number;
	width: number;
	height: number;
	error?: string;
}

interface Mp4ColorInfo {
	primaries: number;
	transfer: number;
	matrix: number;
	fullRange: boolean;
}

function readMp4ColorInfo(path: string): Mp4ColorInfo {
	const bytes = readFileSync(path);
	const marker = Buffer.from("colr");
	let offset = 0;
	while (offset < bytes.length) {
		const markerOffset = bytes.indexOf(marker, offset);
		if (markerOffset < 0) break;
		offset = markerOffset + marker.length;
		if (markerOffset < 4) continue;

		const atomStart = markerOffset - 4;
		const atomSize = bytes.readUInt32BE(atomStart);
		const atomEnd = atomStart + atomSize;
		if (atomSize < 18 || atomEnd > bytes.length) continue;
		const colorType = bytes.toString(
			"ascii",
			markerOffset + 4,
			markerOffset + 8,
		);
		if (colorType !== "nclc" && colorType !== "nclx") continue;

		return {
			primaries: bytes.readUInt16BE(markerOffset + 8),
			transfer: bytes.readUInt16BE(markerOffset + 10),
			matrix: bytes.readUInt16BE(markerOffset + 12),
			fullRange:
				colorType === "nclx" && (bytes[markerOffset + 14] & 0x80) !== 0,
		};
	}
	throw new Error("Exported MP4 has no nclc/nclx color atom");
}

async function selectNativeEncoder(platform: string): Promise<void> {
	// The native VideoToolbox encode preference only applies to premium builds
	// that stage the native codec plugin. Public-only builds must export
	// through the web pipeline; a forced native selection there leaves the
	// export delegate unavailable and the export hangs. Probe the packaged
	// build instead of assuming the platform implies the plugin.
	if (platform !== "macos" && platform !== "ios") return;
	const nativeAvailable = await browser
		.execute(() => {
			const internals = (
				window as typeof window & {
					__TAURI_INTERNALS__?: {
						invoke<T>(
							command: string,
							args: Record<string, unknown>,
						): Promise<T>;
					};
				}
			).__TAURI_INTERNALS__;
			if (!internals) return false;
			return internals
				.invoke<{ loaded: boolean }>("native_plugin_status", {
					pluginId: "native-codec",
				})
				.then((status) => status.loaded)
				.catch(() => false);
		})
		.catch(() => false);
	if (!nativeAvailable) return;
	await browser.execute(() => {
		localStorage.setItem(
			"rimecut-locale",
			JSON.stringify({
				state: { codec: { decode: "web", encode: "native" } },
				version: 0,
			}),
		);
	});
}

describe("Export", () => {
	let platform: string;

	before(async () => {
		platform = getTestPlatform();

		await clearAppState();
		await selectNativeEncoder(platform);
		await openNewProject();
		await suppressDownloadDialog();
		await importMedia("test-panoramic.mp4");
		await waitForMediaItem();
		await addClipToTimeline();
	});

	it("should open export popover", async () => {
		const exportBtn = await $('[data-testid="export-button"]');
		await exportBtn.click();
		await browser.pause(500);

		const confirmBtn = await $('[data-testid="export-confirm-button"]');
		await expect(confirmBtn).toBeExisting();

		const includeAudio = await $("#include-audio");
		await expect(includeAudio).toHaveAttribute("aria-checked", "true");
	});

	it("should start and complete export", async function () {
		// Windows exports through WebCodecs/Media Foundation and Apple through
		// VideoToolbox. Android native export remains isolated from packaged E2E.
		// macOS public-only builds fall back to the web pipeline, whose wasm
		// compositor misses the panorama plugin shader on WebKit (tracked as a
		// Wave 6.1 cross-platform item); premium macOS builds cover native export.
		if (platform !== "windows") {
			this.skip();
			return;
		}

		await suppressDownloadDialog();

		await clickTestId("export-confirm-button");

		await browser.waitUntil(
			async () => {
				const state = await browser.execute(() => {
					const d = document.body.dataset;
					return {
						started: d.testExportStarted || "no",
						done: d.testExportDone || "no",
						includeAudio: d.testExportIncludeAudio || "no",
						bytes: Number(d.testExportBytes || 0),
						maxProgress: Number(d.testExportMaxProgress || 0),
						error:
							document
								.querySelector('[data-testid="export-error-message"]')
								?.textContent?.trim() || "",
					};
				});
				return state.done === "true" || state.error.length > 0;
			},
			{
				timeout: 55000,
				timeoutMsg: "Export timed out; see E2E page diagnostics for state",
			},
		);

		const exportError = await $('[data-testid="export-error-message"]');
		if (await exportError.isExisting()) {
			throw new Error(`Export failed: ${await exportError.getText()}`);
		}

		const evidence = await browser.execute(() => {
			const d = document.body.dataset;
			return {
				started: d.testExportStarted,
				done: d.testExportDone,
				includeAudio: d.testExportIncludeAudio,
				bytes: Number(d.testExportBytes || 0),
				maxProgress: Number(d.testExportMaxProgress || 0),
			};
		});
		expect(evidence.started).toBe("true");
		expect(evidence.done).toBe("true");
		expect(evidence.includeAudio).toBe("true");
		expect(evidence.bytes).toBeGreaterThan(0);
		expect(evidence.maxProgress).toBeGreaterThanOrEqual(0.05);
	});

	it("should preserve SDR color through H.264 export", async function () {
		if (platform !== "windows" && platform !== "macos" && platform !== "ios") {
			this.skip();
			return;
		}

		const outputPath = await browser.execute(
			() => document.body.dataset.testExportPath,
		);
		if (!outputPath) {
			// testExportPath is only recorded by the native export delegate's
			// save dialog; public-only builds export through the web pipeline
			// and cannot provide an output file to sample. Skip rather than
			// fail those builds.
			this.skip();
			return;
		}

		const result = await browser.executeAsync(
			(path: string, done: (result?: ExportColorSample) => void) => {
				type TauriInternals = {
					invoke<T>(command: string, args: Record<string, unknown>): Promise<T>;
				};
				const internals = (
					window as typeof window & { __TAURI_INTERNALS__?: TauriInternals }
				).__TAURI_INTERNALS__;
				if (!internals) {
					done({
						red: 0,
						green: 0,
						blue: 0,
						width: 0,
						height: 0,
						error: "Tauri internals are unavailable",
					});
					return;
				}

				const mediaId = `e2e-export-color-${Date.now()}`;
				const invokeCodec = <T>(
					command: string,
					payload: Record<string, unknown>,
				) =>
					internals.invoke<T>("native_plugin_invoke", {
						pluginId: "native-codec",
						command,
						payload,
					});
				const close = () => invokeCodec<null>("media_close", { mediaId });

				invokeCodec("media_open", { mediaId, path })
					.then(() =>
						invokeCodec<number[]>("media_thumbnail", {
							mediaId,
							timeSecs: 0,
						}),
					)
					.then(async (bytes) => {
						if (bytes.length < 20)
							throw new Error("Decoded thumbnail is empty");
						const readU32 = (offset: number) =>
							(bytes[offset] |
								(bytes[offset + 1] << 8) |
								(bytes[offset + 2] << 16) |
								(bytes[offset + 3] << 24)) >>>
							0;
						const width = readU32(0);
						const height = readU32(4);
						const timestampSecs = new DataView(
							new Uint8Array(bytes.slice(8, 16)).buffer,
						).getFloat64(0, true);
						if (
							width === 0 ||
							height === 0 ||
							width > 400 ||
							height > 400 ||
							!Number.isFinite(timestampSecs) ||
							bytes.length !== 16 + width * height * 4
						) {
							throw new Error("Decoded thumbnail dimensions are invalid");
						}

						const xStart = Math.floor(width * 0.4);
						const xEnd = Math.ceil(width * 0.6);
						const yStart = Math.floor(height * 0.4);
						const yEnd = Math.ceil(height * 0.6);
						let red = 0;
						let green = 0;
						let blue = 0;
						let count = 0;
						for (let y = yStart; y < yEnd; y++) {
							for (let x = xStart; x < xEnd; x++) {
								const offset = 16 + (y * width + x) * 4;
								red += bytes[offset];
								green += bytes[offset + 1];
								blue += bytes[offset + 2];
								count++;
							}
						}
						await close();
						done({
							red: red / count,
							green: green / count,
							blue: blue / count,
							width,
							height,
						});
					})
					.catch(async (error) => {
						try {
							await close();
						} catch {}
						done({
							red: 0,
							green: 0,
							blue: 0,
							width: 0,
							height: 0,
							error: error instanceof Error ? error.message : String(error),
						});
					});
			},
			outputPath,
		);

		if (!result) throw new Error("Export color probe returned no result");
		if (result.error) throw new Error(result.error);
		const channels = [result.red, result.green, result.blue];
		for (const channel of channels) {
			expect(channel).toBeGreaterThanOrEqual(116);
			expect(channel).toBeLessThanOrEqual(140);
		}
		expect(Math.max(...channels) - Math.min(...channels)).toBeLessThanOrEqual(
			4,
		);
		if (platform === "macos") {
			expect(readMp4ColorInfo(outputPath)).toEqual({
				primaries: 1,
				transfer: 1,
				matrix: 1,
				fullRange: false,
			});
		}
	});
});
