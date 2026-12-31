import { describe, expect, spyOn, test } from "bun:test";
import { WorkerScopeController } from "@/lib/headless/worker-scope-controller";
import { ScopeService } from "@/services/scopes/scope-service";
import type { ScopeFrame, ScopeWorkerSource } from "@/services/scopes/types";
import {
	type PreviewScopeSignatureCache,
	matchesPreviewInputRevision,
	resolvePreviewRenderTime,
	resolvePreviewScopeRevision,
	shouldContinueNativePreviewPlayback,
	shouldContinuePreviewPlayback,
	shouldContinueWorkerPlayback,
	shouldRenderPreviewDuringExport,
} from "./preview-render-policy";

describe("preview render policy", () => {
	test("accepts a frame error only for its original generation and content", () => {
		const request = { generation: 3, contentRevision: "before edit" };
		expect(matchesPreviewInputRevision(request, 3, "before edit")).toBe(true);
		expect(matchesPreviewInputRevision(request, 3, "after edit")).toBe(false);
		expect(matchesPreviewInputRevision(request, 4, "before edit")).toBe(false);
	});

	test("renders the preview unless an export is active", () => {
		expect(shouldRenderPreviewDuringExport({ isExporting: false })).toBe(true);
		expect(shouldRenderPreviewDuringExport({ isExporting: true })).toBe(false);
	});

	test("clamps the render time to the last frame time", () => {
		expect(resolvePreviewRenderTime(10, 5)).toBe(5);
		expect(resolvePreviewRenderTime(5, 10)).toBe(5);
		expect(resolvePreviewRenderTime(Number.NaN, 10)).toBe(0);
	});

	test("continues playback only after a presentation with a newer time to render", () => {
		const ready = {
			presented: true,
			isPlaying: true,
			isScrubbing: false,
			renderedTime: 4_000,
			nextTime: 8_000,
		};
		expect(shouldContinueWorkerPlayback(ready)).toBe(true);
		for (const change of [
			{ nextTime: 4_000 },
			{ nextTime: 0 },
			{ nextTime: Number.NaN },
			{ presented: false },
			{ isPlaying: false },
			{ isScrubbing: true },
		]) {
			expect(shouldContinueWorkerPlayback({ ...ready, ...change })).toBe(false);
		}
	});

	test("re-enters non-overlap native preview playback only when playback time advanced past the rendered frame", () => {
		const ready = {
			presented: true,
			deliveryHandedOff: false,
			isNativeDecode: true,
			isPlaying: true,
			isScrubbing: false,
			renderedTime: 4_000,
			nextTime: 8_000,
		};
		expect(shouldContinueNativePreviewPlayback(ready)).toBe(true);
		for (const change of [
			{ nextTime: 4_000 },
			{ nextTime: 2_000 },
			{ nextTime: Number.NaN },
			{ renderedTime: undefined },
			{ deliveryHandedOff: true },
			{ isNativeDecode: false },
			{ presented: false },
			{ isPlaying: false },
			{ isScrubbing: true },
		]) {
			expect(shouldContinueNativePreviewPlayback({ ...ready, ...change })).toBe(
				false,
			);
		}
	});

	test("shouldContinuePreviewPlayback unifies continuation rules across worker and async main-thread drivers", () => {
		expect(
			shouldContinuePreviewPlayback({
				presented: true,
				isPlaying: true,
				isScrubbing: false,
				renderedTime: 1_000,
				nextTime: 2_000,
			}),
		).toBe(true);
		expect(
			shouldContinuePreviewPlayback({
				presented: true,
				isPlaying: true,
				isScrubbing: false,
				renderedTime: 1_000,
				nextTime: 2_000,
				deliveryHandedOff: true,
			}),
		).toBe(false);
		expect(
			shouldContinuePreviewPlayback({
				presented: true,
				isPlaying: true,
				isScrubbing: false,
				renderedTime: 1_000,
				nextTime: 2_000,
				enabled: false,
			}),
		).toBe(false);
	});

	test("caches serialized scope signature across steady-state frames while advancing scopeRevision after plain seeks so open scopes keep receiving new frames", async () => {
		let clock = 0;
		const timer = spyOn(performance, "now").mockImplementation(() => clock);
		let tick: FrameRequestCallback | undefined;
		let listener: ((frame: ScopeFrame) => void) | undefined;
		let closedBitmaps = 0;

		const workerScopeController = new WorkerScopeController<
			{ label: string },
			{ width: number; height: number; close(): void }
		>(
			async () => ({
				width: 960,
				height: 320,
				close() {
					closedBitmaps++;
				},
			}),
			(result) => {
				listener?.({
					surfaceId: "preview",
					generation: result.generation,
					resourceEpoch: 1,
					sequence: result.sequence,
					sourceRevision: result.sourceRevision,
					timeMicroseconds: result.timeMicroseconds,
					sourceKind: "output",
					bitmap: result.bitmap,
				});
			},
			async () => {},
			(error) => {
				throw error;
			},
		);

		const source: ScopeWorkerSource = {
			async configureScopes(_surface, config) {
				workerScopeController.configure(config);
			},
			subscribeScopeFrames(callback) {
				listener = callback;
				return {
					unsubscribe() {
						listener = undefined;
					},
				};
			},
			acknowledgeScopeFrame(_surface, generation, sequence) {
				workerScopeController.ack(generation, sequence);
			},
		};

		const service = new ScopeService(
			(callback) => {
				tick = callback;
				return 1;
			},
			() => {
				tick = undefined;
			},
		);
		service.setWorkerSource(source);
		service.attach();

		let presentedCount = 0;
		service.subscribe("vectorscope", () => {
			presentedCount++;
		});

		let settingsSerializeCount = 0;
		const settings = {
			fps: 30,
			canvasSize: { width: 1920, height: 1080 },
			toJSON() {
				settingsSerializeCount++;
				return { fps: this.fps, canvasSize: this.canvasSize };
			},
		};
		const emptyOverrides = new Map<string, { yaw: number }>();
		let cache: PreviewScopeSignatureCache<typeof settings> | null = null;

		const resolveForCurrentFrame = (
			overrides: ReadonlyMap<string, { yaw: number }> = emptyOverrides,
			renderInputVersion = 7,
		): number => {
			const resolved = resolvePreviewScopeRevision({
				cache,
				projectId: "proj-1",
				settings,
				sceneId: "scene-main",
				renderInputVersion,
				panoramaOverrides: overrides,
				sourceRevision: (signature) => service.sourceRevision(signature),
			});
			cache = resolved.nextCache;
			return resolved.scopeRevision;
		};

		try {
			// 1. Steady-state frame 1: serializes settings once and presents scope frame.
			const rev1 = resolveForCurrentFrame();
			expect(settingsSerializeCount).toBe(1);
			workerScopeController.submit(
				{ label: "frame-0ms" },
				{
					sourceRevision: rev1,
					timeMicroseconds: 0,
					sourceKind: "output",
					contentRevision: 1,
				},
			);
			await Promise.resolve();
			tick?.(0);
			expect(presentedCount).toBe(1);

			// 2. Steady-state frame 2 (playback advances without seek or document edit):
			// reuses cached signature without re-serializing settings and keeps rev1.
			clock += 100;
			const revSteady = resolveForCurrentFrame();
			expect(revSteady).toBe(rev1);
			expect(settingsSerializeCount).toBe(1);
			workerScopeController.submit(
				{ label: "frame-33ms" },
				{
					sourceRevision: revSteady,
					timeMicroseconds: 33_333,
					sourceKind: "output",
					contentRevision: 1,
				},
			);
			await Promise.resolve();
			tick?.(0);
			expect(presentedCount).toBe(2);

			// 3. Plain playhead seek WITHOUT modifying project, settings, scene, timeline, or overrides.
			service.invalidateSource();

			// Any stale pre-seek bitmap carrying rev1 is rejected before UI presentation.
			listener?.({
				surfaceId: "preview",
				generation: 2,
				resourceEpoch: 1,
				sequence: 99,
				sourceRevision: rev1,
				timeMicroseconds: 66_667,
				sourceKind: "output",
				bitmap: {
					width: 960,
					height: 320,
					close() {
						closedBitmaps++;
					},
				},
			});
			tick?.(0);
			expect(presentedCount).toBe(2);

			// Post-seek render with completely unchanged document inputs still reuses cached
			// serialized signature (no extra JSON.stringify) while advancing scopeRevision
			// so ScopeService accepts and presents the post-seek scope bitmap.
			clock += 100;
			const revAfterSeek = resolveForCurrentFrame();
			expect(revAfterSeek).toBeGreaterThan(rev1);
			expect(settingsSerializeCount).toBe(1);

			workerScopeController.submit(
				{ label: "frame-after-seek-2s" },
				{
					sourceRevision: revAfterSeek,
					timeMicroseconds: 2_000_000,
					sourceKind: "output",
					contentRevision: 1,
				},
			);
			await Promise.resolve();
			tick?.(0);
			expect(presentedCount).toBe(3);

			// Subsequent post-seek steady-state frames also keep delivering without re-serializing.
			clock += 100;
			const revPostSeekSteady = resolveForCurrentFrame();
			expect(revPostSeekSteady).toBe(revAfterSeek);
			expect(settingsSerializeCount).toBe(1);
			workerScopeController.submit(
				{ label: "frame-after-seek-2.033s" },
				{
					sourceRevision: revPostSeekSteady,
					timeMicroseconds: 2_033_333,
					sourceKind: "output",
					contentRevision: 1,
				},
			);
			await Promise.resolve();
			tick?.(0);
			expect(presentedCount).toBe(4);

			// 4. Document/timeline edit refreshes the cached signature and advances scopeRevision.
			const revAfterEdit = resolveForCurrentFrame(
				new Map([["clip-1", { yaw: 15 }]]),
				8,
			);
			expect(revAfterEdit).toBeGreaterThan(revAfterSeek);
			expect(settingsSerializeCount).toBe(2);
			expect(closedBitmaps).toBe(5);
		} finally {
			service.detach();
			await workerScopeController.dispose();
			timer.mockRestore();
		}
	});
});
