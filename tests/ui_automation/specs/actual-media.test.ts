import type { EditorCore } from "../../../apps/web/src/core";
import type { GyroMetadata } from "@rimecut/gyro-engine-wasm";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	addClipToTimeline,
	clearAppState,
	getTestPlatform,
	importMedia,
	openNewProject,
	waitForMediaItem,
} from "../helpers/editor";

const resultsDirectory = resolve(
	process.env.RIMECUT_E2E_RESULTS || "./e2e-results",
);

interface ExportProbeState {
	started: string;
	done: string;
	includeAudio: string;
	bytes: number;
	maxProgress: number;
	error: string;
}

describe("Actual media parity smoke", () => {
	before(async function (this: Mocha.Context) {
		if (!process.env.RIMECUT_EXTERNAL_FIXTURE_ROOT) {
			// Canonical fixtures are external media that never enters the
			// repository; hosts without the fixture root skip this suite
			// instead of failing the pipeline.
			this.skip();
		}
		await clearAppState();
		await openNewProject();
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
		const useNativeFixturePath = ["windows", "macos", "linux"].includes(
			getTestPlatform(),
		);
		await importMedia("hero8.mp4", useNativeFixturePath);
		await waitForMediaItem();
		await importMedia("hero8.mp4", useNativeFixturePath);
		await browser.waitUntil(
			async () => {
				const items = await $$('[data-testid^="media-item-"]');
				return (await items.length) >= 2;
			},
			{
				timeout: 30000,
				timeoutMsg: "second actual-media item did not appear",
			},
		);
		await addClipToTimeline();
	});

	it("persists imported IMU samples under each asset's stabilizer reference", async () => {
		const samples = await browser.executeAsync(
			async (
				done: (
					value:
						| {
								id: string;
								ref?: string;
								hasImu?: boolean;
								expected?: number;
								actual: number;
						  }
						| string,
				) => void,
			) => {
				let db: IDBDatabase | undefined;
				try {
					const editor = (
						window as typeof window & { __rimecutEditor?: EditorCore }
					).__rimecutEditor;
					if (!editor) throw new Error("Editor is unavailable");
					db = await new Promise<IDBDatabase>((resolve, reject) => {
						const request = indexedDB.open("rimecut-telemetry");
						request.onsuccess = () => resolve(request.result);
						request.onerror = () => reject(request.error);
					});
					const transaction = db.transaction("imu");
					done(
						await Promise.all(
							editor.media.getAssets().map(async (asset) => {
								const gyro = asset.gyro as GyroMetadata | undefined;
								const stored = await new Promise<unknown[] | undefined>(
									(resolve, reject) => {
										const request = transaction
											.objectStore("imu")
											.get(gyro?.imuDataRef ?? asset.id);
										request.onsuccess = () => resolve(request.result);
										request.onerror = () => reject(request.error);
									},
								);
								return {
									id: asset.id,
									ref: gyro?.imuDataRef,
									hasImu: gyro?.hasImu,
									expected: gyro?.sampleCount,
									actual: stored?.length ?? 0,
								};
							}),
						),
					);
				} catch (error) {
					done(error instanceof Error ? error.message : String(error));
				} finally {
					db?.close();
				}
			},
		);
		if (typeof samples === "string") throw new Error(samples);
		expect(samples).toHaveLength(2);
		for (const sample of samples) {
			expect(sample.hasImu).toBe(true);
			expect(sample.ref).toBe(sample.id);
			expect(sample.actual).toBe(sample.expected);
		}
	});

	it("imports, plays, seeks, replays, and captures actual-media preview evidence", async () => {
		await browser.keys(["Space"]);
		await browser.pause(1500);
		await browser.keys(["Space"]);
		const playhead = await $('[role="slider"][aria-label="Timeline playhead"]');
		await playhead.click();
		await browser.keys(["ArrowRight"]);
		await browser.keys(["Space"]);
		await browser.pause(500);
		await browser.keys(["Space"]);
		mkdirSync(resultsDirectory, { recursive: true });
		await browser.saveScreenshot(
			join(resultsDirectory, "actual-media-preview-replay.png"),
		);
		const state = await browser.execute(() => ({
			url: window.location.href,
			runtimeError: document.body.dataset.e2eRuntimeError || "",
			mediaItems: document.querySelectorAll('[data-testid^="media-item-"]')
				.length,
			timelineElements: document.querySelectorAll(
				'[data-testid="timeline-element"]',
			).length,
		}));
		writeFileSync(
			join(resultsDirectory, "actual-media-preview-state.json"),
			`${JSON.stringify(state, null, 2)}\n`,
		);
		expect(state.runtimeError).toBe("");
		expect(state.mediaItems).toBeGreaterThanOrEqual(2);
		expect(state.timelineElements).toBeGreaterThanOrEqual(1);
	});

	it("exports actual-media project bytes for independent ffprobe", async () => {
		await browser.execute(() => {
			const page = window as typeof window & {
				__rimecutExportBlob?: Blob;
				__rimecutOriginalCreateObjectURL?: typeof URL.createObjectURL;
			};
			page.__rimecutOriginalCreateObjectURL = URL.createObjectURL.bind(URL);
			URL.createObjectURL = (value: Blob | MediaSource) => {
				if (value instanceof Blob) page.__rimecutExportBlob = value;
				return (
					page.__rimecutOriginalCreateObjectURL?.(value) || "blob:rimecut-test"
				);
			};
			document.body.dataset.testSuppressDownload = "false";
		});
		const exportButton = await $('[data-testid="export-button"]');
		await exportButton.click();
		await browser.pause(500);
		await $('[data-testid="export-confirm-button"]').click();
		await browser.waitUntil(
			async () => {
				const state = (await browser.execute(() => {
					const data = document.body.dataset;
					return {
						started: data.testExportStarted || "no",
						done: data.testExportDone || "no",
						bytes: Number(data.testExportBytes || 0),
						maxProgress: Number(data.testExportMaxProgress || 0),
						error:
							document
								.querySelector('[data-testid="export-error-message"]')
								?.textContent?.trim() || "",
					};
				})) as ExportProbeState;
				return state.done === "true" || state.error.length > 0;
			},
			{ timeout: 120000, timeoutMsg: "actual-media export timed out" },
		);
		const state = (await browser.execute(() => {
			const data = document.body.dataset;
			return {
				started: data.testExportStarted || "no",
				done: data.testExportDone || "no",
				bytes: Number(data.testExportBytes || 0),
				maxProgress: Number(data.testExportMaxProgress || 0),
				error:
					document
						.querySelector('[data-testid="export-error-message"]')
						?.textContent?.trim() || "",
			};
		})) as ExportProbeState;
		if (state.error) throw new Error(state.error);
		const bytes = (await browser.executeAsync(
			(done: (value: number[]) => void) => {
				const page = window as typeof window & { __rimecutExportBlob?: Blob };
				page.__rimecutExportBlob
					?.arrayBuffer()
					.then((buffer) => done(Array.from(new Uint8Array(buffer))))
					.catch(() => done([]));
			},
		)) as number[];
		const output = join(resultsDirectory, "actual-media-export.mp4");
		mkdirSync(resultsDirectory, { recursive: true });
		writeFileSync(output, Buffer.from(bytes));
		writeFileSync(
			join(resultsDirectory, "actual-media-export-state.json"),
			`${JSON.stringify({ ...state, capturedBytes: bytes.length, output }, null, 2)}\n`,
		);
		expect(state.started).toBe("true");
		expect(state.done).toBe("true");
		expect(state.maxProgress).toBe(1);
		expect(state.bytes).toBeGreaterThan(0);
		expect(bytes.length).toBe(state.bytes);
		const probe = JSON.parse(
			execFileSync(
				"ffprobe",
				[
					"-v",
					"error",
					"-count_frames",
					"-show_format",
					"-show_streams",
					"-of",
					"json",
					output,
				],
				{ encoding: "utf8" },
			),
		) as {
			format: { duration: string; size: string };
			streams: Array<{
				codec_type: string;
				codec_name: string;
				width?: number;
				height?: number;
				avg_frame_rate: string;
				nb_read_frames?: string;
			}>;
		};
		writeFileSync(
			join(resultsDirectory, "actual-media-export-ffprobe.json"),
			`${JSON.stringify(probe, null, 2)}\n`,
		);
		const video = probe.streams.find((stream) => stream.codec_type === "video");
		const audio = probe.streams.find((stream) => stream.codec_type === "audio");
		expect(Number(probe.format.size)).toBe(state.bytes);
		expect(Number(probe.format.duration)).toBeGreaterThan(12.6);
		expect(video).toMatchObject({
			codec_name: "h264",
			width: 1908,
			height: 1080,
			avg_frame_rate: "30/1",
			nb_read_frames: "379",
		});
		expect(audio?.codec_name).toBe("aac");
	});

	it("exports the same actual-media project without an audio stream", async () => {
		await browser.execute(() => {
			const page = window as typeof window & { __rimecutExportBlob?: Blob };
			delete page.__rimecutExportBlob;
			delete document.body.dataset.testExportDone;
			document.body.dataset.testSuppressDownload = "false";
		});
		await $('[data-testid="export-button"]').click();
		await browser.waitUntil(
			async () =>
				(await $("#include-audio").getAttribute("aria-checked")) === "true",
			{ timeout: 10000, timeoutMsg: "include-audio checkbox was not ready" },
		);
		await browser.execute(() => {
			document.querySelector<HTMLElement>("#include-audio")?.click();
		});
		await browser.waitUntil(
			async () =>
				(await $("#include-audio").getAttribute("aria-checked")) === "false",
			{ timeout: 10000, timeoutMsg: "include-audio checkbox did not clear" },
		);
		await $('[data-testid="export-confirm-button"]').click();
		await browser.waitUntil(
			async () => {
				const state = (await browser.execute(() => {
					const data = document.body.dataset;
					return {
						done: data.testExportDone || "no",
						error:
							document
								.querySelector('[data-testid="export-error-message"]')
								?.textContent?.trim() || "",
					};
				})) as Pick<ExportProbeState, "done" | "error">;
				return state.done === "true" || state.error.length > 0;
			},
			{ timeout: 120000, timeoutMsg: "no-audio actual-media export timed out" },
		);
		const state = (await browser.execute(() => {
			const data = document.body.dataset;
			return {
				started: data.testExportStarted || "no",
				done: data.testExportDone || "no",
				includeAudio: data.testExportIncludeAudio || "no",
				bytes: Number(data.testExportBytes || 0),
				maxProgress: Number(data.testExportMaxProgress || 0),
				error:
					document
						.querySelector('[data-testid="export-error-message"]')
						?.textContent?.trim() || "",
			};
		})) as ExportProbeState;
		if (state.error) throw new Error(state.error);
		const bytes = (await browser.executeAsync(
			(done: (value: number[]) => void) => {
				const page = window as typeof window & { __rimecutExportBlob?: Blob };
				page.__rimecutExportBlob
					?.arrayBuffer()
					.then((buffer) => done(Array.from(new Uint8Array(buffer))))
					.catch(() => done([]));
			},
		)) as number[];
		const output = join(resultsDirectory, "actual-media-export-no-audio.mp4");
		mkdirSync(resultsDirectory, { recursive: true });
		writeFileSync(output, Buffer.from(bytes));
		const probe = JSON.parse(
			execFileSync(
				"ffprobe",
				[
					"-v",
					"error",
					"-count_frames",
					"-show_format",
					"-show_streams",
					"-of",
					"json",
					output,
				],
				{ encoding: "utf8" },
			),
		) as {
			format: { duration: string; size: string };
			streams: Array<{
				codec_type: string;
				codec_name: string;
				width?: number;
				height?: number;
				avg_frame_rate: string;
				nb_read_frames?: string;
			}>;
		};
		writeFileSync(
			join(resultsDirectory, "actual-media-export-no-audio-state.json"),
			`${JSON.stringify({ ...state, capturedBytes: bytes.length, output }, null, 2)}\n`,
		);
		writeFileSync(
			join(resultsDirectory, "actual-media-export-no-audio-ffprobe.json"),
			`${JSON.stringify(probe, null, 2)}\n`,
		);
		expect(state.started).toBe("true");
		expect(state.done).toBe("true");
		expect(state.includeAudio).toBe("false");
		expect(state.maxProgress).toBe(1);
		expect(bytes.length).toBe(state.bytes);
		expect(Number(probe.format.size)).toBe(state.bytes);
		expect(Number(probe.format.duration)).toBeGreaterThan(12.6);
		expect(
			probe.streams.find((stream) => stream.codec_type === "video"),
		).toMatchObject({
			codec_name: "h264",
			width: 1908,
			height: 1080,
			avg_frame_rate: "30/1",
			nb_read_frames: "379",
		});
		expect(probe.streams.some((stream) => stream.codec_type === "audio")).toBe(
			false,
		);
	});

	it("cancels an in-progress actual-media export without producing bytes", async () => {
		await browser.execute(() => {
			const page = window as typeof window & { __rimecutExportBlob?: Blob };
			delete page.__rimecutExportBlob;
			delete document.body.dataset.testExportDone;
			document.body.dataset.testExportBytes = "0";
			document.body.dataset.testSuppressDownload = "false";
		});
		await $('[data-testid="export-button"]').click();
		await $('[data-testid="export-confirm-button"]').click();
		await browser.waitUntil(
			async () => {
				const progress = Number(
					await browser.execute(
						() => document.body.dataset.testExportMaxProgress || "0",
					),
				);
				return progress > 0 && progress < 1;
			},
			{
				timeout: 10000,
				timeoutMsg: "export did not enter cancellable progress",
			},
		);
		await $('[data-testid="export-cancel-button"]').click();
		await browser.waitUntil(
			async () =>
				!(await $('[data-testid="export-cancel-button"]').isExisting()),
			{
				timeout: 10000,
				timeoutMsg: "export dialog did not close after cancel",
			},
		);
		const state = await browser.execute(() => {
			const page = window as typeof window & { __rimecutExportBlob?: Blob };
			const data = document.body.dataset;
			return {
				started: data.testExportStarted || "no",
				done: data.testExportDone || "no",
				bytes: Number(data.testExportBytes || 0),
				maxProgress: Number(data.testExportMaxProgress || 0),
				hasBlob: page.__rimecutExportBlob instanceof Blob,
			};
		});
		mkdirSync(resultsDirectory, { recursive: true });
		writeFileSync(
			join(resultsDirectory, "actual-media-export-cancel-state.json"),
			`${JSON.stringify(state, null, 2)}\n`,
		);
		expect(state.started).toBe("true");
		expect(state.done).toBe("no");
		expect(state.bytes).toBe(0);
		expect(state.maxProgress).toBeGreaterThan(0);
		expect(state.maxProgress).toBeLessThan(1);
		expect(state.hasBlob).toBe(false);
	});

	it("exports the actual-media project as HEVC with AAC audio", async () => {
		await browser.execute(() => {
			const page = window as typeof window & { __rimecutExportBlob?: Blob };
			delete page.__rimecutExportBlob;
			delete document.body.dataset.testExportDone;
			document.body.dataset.testExportBytes = "0";
			document.body.dataset.testSuppressDownload = "false";
		});
		await $('[data-testid="export-button"]').click();
		await browser.waitUntil(
			async () => await $("#encoder-mp4-hevc").isExisting(),
			{ timeout: 10000, timeoutMsg: "HEVC export option was not rendered" },
		);
		const hevc = await $("#encoder-mp4-hevc");
		if ((await hevc.isEnabled()) === false) {
			throw new Error("HEVC export option is unavailable on this runtime");
		}
		await hevc.click();
		const includeAudio = await $("#include-audio");
		if ((await includeAudio.getAttribute("aria-checked")) !== "true") {
			await includeAudio.click();
		}
		await browser.waitUntil(
			async () =>
				(await $("#include-audio").getAttribute("aria-checked")) === "true",
			{ timeout: 10000, timeoutMsg: "include-audio checkbox did not enable" },
		);
		await $('[data-testid="export-confirm-button"]').click();
		await browser.waitUntil(
			async () => {
				const state = (await browser.execute(() => {
					const data = document.body.dataset;
					return {
						done: data.testExportDone || "no",
						error:
							document
								.querySelector('[data-testid="export-error-message"]')
								?.textContent?.trim() || "",
					};
				})) as Pick<ExportProbeState, "done" | "error">;
				return state.done === "true" || state.error.length > 0;
			},
			{ timeout: 120000, timeoutMsg: "HEVC actual-media export timed out" },
		);
		const state = (await browser.execute(() => {
			const data = document.body.dataset;
			return {
				started: data.testExportStarted || "no",
				done: data.testExportDone || "no",
				includeAudio: data.testExportIncludeAudio || "no",
				bytes: Number(data.testExportBytes || 0),
				maxProgress: Number(data.testExportMaxProgress || 0),
				error:
					document
						.querySelector('[data-testid="export-error-message"]')
						?.textContent?.trim() || "",
			};
		})) as ExportProbeState;
		if (state.error) throw new Error(state.error);
		const bytes = (await browser.executeAsync(
			(done: (value: number[]) => void) => {
				const page = window as typeof window & { __rimecutExportBlob?: Blob };
				page.__rimecutExportBlob
					?.arrayBuffer()
					.then((buffer) => done(Array.from(new Uint8Array(buffer))))
					.catch(() => done([]));
			},
		)) as number[];
		const output = join(resultsDirectory, "actual-media-export-hevc.mp4");
		mkdirSync(resultsDirectory, { recursive: true });
		writeFileSync(output, Buffer.from(bytes));
		const probe = JSON.parse(
			execFileSync(
				"ffprobe",
				[
					"-v",
					"error",
					"-count_frames",
					"-show_format",
					"-show_streams",
					"-of",
					"json",
					output,
				],
				{ encoding: "utf8" },
			),
		) as {
			format: { duration: string; size: string };
			streams: Array<{
				codec_type: string;
				codec_name: string;
				profile?: string;
				width?: number;
				height?: number;
				avg_frame_rate: string;
				nb_read_frames?: string;
			}>;
		};
		writeFileSync(
			join(resultsDirectory, "actual-media-export-hevc-state.json"),
			`${JSON.stringify({ ...state, capturedBytes: bytes.length, output }, null, 2)}\n`,
		);
		writeFileSync(
			join(resultsDirectory, "actual-media-export-hevc-ffprobe.json"),
			`${JSON.stringify(probe, null, 2)}\n`,
		);
		expect(state.started).toBe("true");
		expect(state.done).toBe("true");
		expect(state.includeAudio).toBe("true");
		expect(state.maxProgress).toBe(1);
		expect(bytes.length).toBe(state.bytes);
		expect(Number(probe.format.size)).toBe(state.bytes);
		expect(Number(probe.format.duration)).toBeGreaterThan(12.6);
		expect(
			probe.streams.find((stream) => stream.codec_type === "video"),
		).toMatchObject({
			codec_name: "hevc",
			width: 1908,
			height: 1080,
			avg_frame_rate: "30/1",
			nb_read_frames: "379",
		});
		expect(
			probe.streams.find((stream) => stream.codec_type === "audio"),
		).toMatchObject({
			codec_name: "aac",
		});
	});
});
