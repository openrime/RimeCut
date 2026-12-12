import { describe, expect, test } from "bun:test";
import type { MediaSource } from "@rimecut/api";
import type { EditorCore } from "@/core";
import type { MediaAsset } from "@/lib/media/types";
import type {
	DualLensCalibration,
	PerLensCalibration,
} from "@rimecut/media-telemetry";
import type { VideoElement } from "@/lib/timeline";
import type { SceneTracks } from "@/lib/timeline";
import { mediaTime } from "@/lib/wasm";
import type {
	OnlineCalibrationAdapter,
	OnlineCalibrationProvider,
	OnlineCalibrationProviderContext,
	OnlineCalibrationResult,
} from "@rimecut/panorama-contract";
import { createOnlineCalibrationService } from "../online-calibration-service";

const lens: PerLensCalibration = {
	fx: 1000,
	fy: 1000,
	cx: 500,
	cy: 500,
	xi: 0,
	radialDistortion: [0, 0, 0],
	tangentialDistortion: [0, 0],
	calibWidth: 1000,
	calibHeight: 1000,
};

const sourceCalibration: DualLensCalibration = {
	projectionModel: "mei",
	primary: lens,
	secondary: lens,
	secondaryToPrimaryQ: [1, 0, 0, 0],
};

function element(): VideoElement {
	return {
		id: "element",
		type: "video",
		name: "Dual lens",
		mediaId: "media",
		params: {},
		startTime: mediaTime({ ticks: 0 }),
		duration: mediaTime({ ticks: 240_000 }),
		trimStart: mediaTime({ ticks: 60_000 }),
		trimEnd: mediaTime({ ticks: 0 }),
	};
}

function asset(online?: MediaAsset["onlinePanoramaCalibration"]): MediaAsset {
	return {
		id: "media",
		name: "dual.mp4",
		type: "video",
		size: 10,
		lastModified: 0,
		source: { kind: "file", file: new File(["x"], "dual.mp4") },
		gyro: { dualLensCalibration: sourceCalibration },
		...(online ? { onlinePanoramaCalibration: online } : {}),
	} as MediaAsset;
}

function result(): OnlineCalibrationResult {
	return {
		version: 1,
		algorithmId: "test/v1",
		calibration: { ...sourceCalibration, primary: { ...lens, fx: 1200 } },
	};
}

interface EditorFixture {
	editor: EditorCore;
	updates: Array<{
		projectId: string;
		mediaId: string;
		patch: Partial<MediaAsset>;
	}>;
	begin: Array<{ traceId: string; mediaId: string; elementId: string }>;
	marks: Array<{ traceId: string; assets: readonly unknown[] }>;
	cancels: string[];
	paused: number;
	setPlaying(value: boolean): void;
	setProjectId(id: string): void;
	setSession(id: string): void;
	setOnline(value: MediaAsset["onlinePanoramaCalibration"]): void;
}

function createEditorFixture(
	initial: {
		projectId?: string;
		online?: MediaAsset["onlinePanoramaCalibration"];
	} = {},
): EditorFixture {
	let projectId = initial.projectId ?? "project";
	let session = { session: "one" };
	let assets = [asset(initial.online)];
	const tracks: SceneTracks = {
		main: {
			id: "main",
			name: "Main",
			type: "video",
			elements: [element()],
			muted: false,
			hidden: false,
		},
		overlay: [],
		audio: [],
	};
	const updates: EditorFixture["updates"] = [];
	const begin: EditorFixture["begin"] = [];
	const marks: EditorFixture["marks"] = [];
	const cancels: string[] = [];
	let paused = 0;
	let playing = false;
	const playbackListeners = new Set<() => void>();
	const editor = {
		getHeadlessSession: () => session,
		project: {
			getActiveOrNull: () => ({ metadata: { id: projectId } }),
		},
		scenes: {
			getActiveSceneOrNull: () => ({ id: "scene", tracks }),
		},
		media: {
			getAssets: () => assets,
			updateMediaAssetMetadata: async ({
				projectId: updateProjectId,
				mediaId,
				patch,
			}: {
				projectId: string;
				mediaId: string;
				patch: Partial<MediaAsset>;
			}) => {
				updates.push({ projectId: updateProjectId, mediaId, patch });
				const current = assets.find((item) => item.id === mediaId);
				if (!current) throw new Error("missing asset");
				const next = { ...current, ...patch } as MediaAsset;
				assets = assets.map((item) => (item.id === mediaId ? next : item));
				return next;
			},
		},
		renderer: {
			getPresentedSourceFrame: () => undefined,
			beginCalibrationPresentation: (
				traceId: string,
				mediaId: string,
				elementId: string,
			) => begin.push({ traceId, mediaId, elementId }),
			markCalibrationCommitted: (
				traceId: string,
				mediaAssets: readonly unknown[],
			) => marks.push({ traceId, assets: mediaAssets }),
			cancelCalibrationPresentation: (traceId: string) => cancels.push(traceId),
		},
		playback: {
			getIsPlaying: () => playing,
			subscribe: (listener: () => void) => {
				playbackListeners.add(listener);
				return () => playbackListeners.delete(listener);
			},
			getCurrentTime: () => mediaTime({ ticks: 120_000 }),
			pause: () => {
				paused += 1;
			},
		},
	} as unknown as EditorCore;
	return {
		editor,
		updates,
		begin,
		marks,
		cancels,
		get paused() {
			return paused;
		},
		setPlaying(value) {
			playing = value;
			for (const listener of playbackListeners) listener();
		},
		setProjectId(id) {
			projectId = id;
		},
		setSession(id) {
			session = { session: id };
		},
		setOnline(value) {
			assets = [asset(value)];
		},
	};
}

function provider(
	create: (
		context: OnlineCalibrationProviderContext,
	) => OnlineCalibrationAdapter,
	supportedSourceExtensions: readonly string[] = [".mp4"],
): OnlineCalibrationProvider {
	return { createAdapter: create, supportedSourceExtensions };
}

const noNative = async () => undefined;

describe("online calibration host service", () => {
	test("fails closed for empty or missing provider format declarations", async () => {
		const fixture = createEditorFixture();
		const selectedProvider = provider(() => {
			throw new Error("must not create an adapter");
		}, []);
		const service = createOnlineCalibrationService(fixture.editor, {
			getProvider: () => selectedProvider,
		});
		for (const missingDeclaration of [false, true]) {
			if (missingDeclaration)
				Reflect.deleteProperty(selectedProvider, "supportedSourceExtensions");
			expect(service.getAvailability("element")).toEqual({
				enabled: false,
				reason: "unsupported-source-format",
			});
			await service.start("element");
		}
		expect(fixture.begin).toEqual([]);
		expect(service.getState().status).toBe("idle");
	});

	test("blocks unsupported source formats before creating a task or probing native", async () => {
		const fixture = createEditorFixture();
		let probes = 0;
		let adapters = 0;
		const service = createOnlineCalibrationService(fixture.editor, {
			loadNativeInvoke: async () => {
				probes += 1;
				return undefined;
			},
			getProvider: () =>
				provider(() => {
					adapters += 1;
					return { run: async () => result() };
				}, [".rimv"]),
		});
		// A valid dual-lens calibration alone does not make an MP4 supported.
		expect(service.getAvailability("element")).toEqual({
			enabled: false,
			reason: "unsupported-source-format",
		});
		await service.start("element");
		expect(probes).toBe(0);
		expect(adapters).toBe(0);
		expect(fixture.begin).toEqual([]);
		expect(fixture.updates).toEqual([]);
		expect(service.getState().status).toBe("idle");
	});

	test("matches the actual source rather than the asset label across source kinds", () => {
		const fixture = createEditorFixture();
		const service = createOnlineCalibrationService(fixture.editor, {
			getProvider: () =>
				provider(() => ({ run: async () => result() }), [".rimv"]),
		});
		const media = fixture.editor.media.getAssets()[0];
		for (const source of [
			{ kind: "file", file: new File([], "clip.RIMV") },
			{ kind: "native-path", path: "C:/media/clip.RiMv" },
			{ kind: "app-container-path", path: "media/clip.rimv" },
			{
				kind: "content-uri",
				capabilityId: "test-grant",
				grantDisposition: "persisted",
				uri: "content://media/123",
				displayName: "clip.rimv",
			},
			{
				kind: "content-uri",
				capabilityId: "test-grant",
				grantDisposition: "persisted",
				uri: "content://media/clip.rimv",
			},
		] satisfies MediaSource[]) {
			media.source = source;
			expect(service.getAvailability("element")).toEqual({ enabled: true });
		}
		media.name = "label.rimv";
		for (const source of [
			{ kind: "native-path", path: "C:/media/clip.insv" },
			{ kind: "native-path", path: "C:/media/clip.rimv.mp4" },
			{ kind: "native-path", path: "C:/media/folder.rimv/clip" },
			{
				kind: "content-uri",
				capabilityId: "test-grant",
				grantDisposition: "persisted",
				uri: "content://media/123",
			},
		] satisfies MediaSource[]) {
			media.source = source;
			expect(service.getAvailability("element")).toEqual({
				enabled: false,
				reason: "unsupported-source-format",
			});
		}
	});

	test("rechecks format support at start and still permits resetting an unsupported source", async () => {
		const fixture = createEditorFixture({
			online: {
				version: 1,
				calibration: sourceCalibration,
				sourceTime: 0,
				algorithmId: "previous/v1",
				updatedAt: 1,
			},
		});
		const service = createOnlineCalibrationService(fixture.editor, {
			getProvider: () =>
				provider(() => {
					throw new Error("must not create an adapter");
				}),
		});
		expect(service.getAvailability("element")).toEqual({ enabled: true });
		fixture.editor.media.getAssets()[0].source = {
			kind: "file",
			file: new File([], "clip.insv"),
		};
		await service.start("element");
		expect(fixture.begin).toEqual([]);
		expect(fixture.updates).toEqual([]);
		await service.reset("media");
		expect(fixture.updates).toHaveLength(1);
		expect(fixture.updates[0].patch.onlinePanoramaCalibration).toBeUndefined();
		expect(service.getState().status).toBe("reset");
	});

	test("runs the provider, maps source ticks, persists and marks presentation", async () => {
		const fixture = createEditorFixture();
		const requests: unknown[] = [];
		const service = createOnlineCalibrationService(fixture.editor, {
			loadNativeInvoke: noNative,
			getProvider: () =>
				provider((context) => {
					expect(context.source).toBe(
						fixture.editor.media.getAssets()[0].source,
					);
					return {
						async run(request, { onProgress }) {
							requests.push(request);
							onProgress(1);
							return result();
						},
					};
				}),
		});
		expect(service.getAvailability("element")).toEqual({ enabled: true });
		await service.start("element");
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			projectId: "project",
			mediaId: "media",
			elementId: "element",
			timelineTime: 120_000,
			// trimStart 60k + 60k elapsed timeline ticks.
			sourceTime: 180_000,
			original: sourceCalibration,
			current: sourceCalibration,
		});
		expect(fixture.paused).toBe(0);
		expect(fixture.begin).toHaveLength(1);
		expect(fixture.updates).toHaveLength(1);
		expect(fixture.updates[0]).toMatchObject({
			projectId: "project",
			mediaId: "media",
		});
		expect(fixture.updates[0].patch.onlinePanoramaCalibration).toMatchObject({
			version: 1,
			algorithmId: "test/v1",
			sourceTime: 180_000,
		});
		expect(fixture.marks).toHaveLength(1);
		expect(fixture.marks[0].assets).toBe(fixture.editor.media.getAssets());
		expect(fixture.cancels).toEqual([]);
		expect(service.getState().status).toBe("success");
	});

	test("requires the user to pause before starting and notifies playback availability", async () => {
		const fixture = createEditorFixture();
		let probes = 0;
		const service = createOnlineCalibrationService(fixture.editor, {
			loadNativeInvoke: async () => {
				probes += 1;
				return undefined;
			},
			getProvider: () => provider(() => ({ run: async () => result() })),
		});
		const reasons: Array<string | undefined> = [];
		const unsubscribe = service.subscribe(() => {
			reasons.push(service.getAvailability("element").reason);
		});
		fixture.setPlaying(true);
		expect(reasons).toEqual(["playing"]);
		expect(service.getAvailability("element")).toEqual({
			enabled: false,
			reason: "playing",
		});
		await service.start("element");
		expect(probes).toBe(0);
		expect(fixture.begin).toEqual([]);
		expect(fixture.updates).toEqual([]);
		expect(fixture.paused).toBe(0);
		fixture.setPlaying(false);
		expect(reasons).toEqual(["playing", undefined]);
		unsubscribe();
		fixture.setPlaying(true);
		expect(reasons).toHaveLength(2);
		fixture.setPlaying(false);
		await service.start("element");
		expect(probes).toBe(1);
		expect(fixture.updates).toHaveLength(1);
		expect(fixture.paused).toBe(0);
	});

	test("resuming playback while solving discards the result", async () => {
		const fixture = createEditorFixture();
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const service = createOnlineCalibrationService(fixture.editor, {
			loadNativeInvoke: noNative,
			getProvider: () =>
				provider(() => ({
					async run() {
						started.resolve();
						await gate.promise;
						return result();
					},
				})),
		});
		const run = service.start("element");
		await started.promise;
		fixture.setPlaying(true);
		gate.resolve();
		await run;
		expect(fixture.updates).toEqual([]);
		expect(fixture.marks).toEqual([]);
		expect(fixture.cancels).toHaveLength(1);
		expect(fixture.paused).toBe(0);
		expect(service.getState().status).toBe("cancelled");
	});

	test("uses the presented PTS only when it matches the current element time", async () => {
		const fixture = createEditorFixture();
		const requests: Array<{ sourceTime: number }> = [];
		const renderer = fixture.editor.renderer as unknown as {
			getPresentedSourceFrame: () => {
				elementId: string;
				sourcePtsUs: number;
				elementLocalTime: number;
			};
		};
		renderer.getPresentedSourceFrame = () => ({
			elementId: "element",
			sourcePtsUs: 1_000_000,
			elementLocalTime: 120_000,
		});
		const service = createOnlineCalibrationService(fixture.editor, {
			loadNativeInvoke: noNative,
			getProvider: () =>
				provider(() => ({
					async run(request) {
						requests.push(request);
						return result();
					},
				})),
		});
		await service.start("element");
		expect(requests[0].sourceTime).toBe(120_000);
	});

	test("a stale presented frame falls back to the retime mapping", async () => {
		const fixture = createEditorFixture();
		const requests: Array<{ sourceTime: number }> = [];
		const renderer = fixture.editor.renderer as unknown as {
			getPresentedSourceFrame: () => {
				elementId: string;
				sourcePtsUs: number;
				elementLocalTime: number;
			};
		};
		renderer.getPresentedSourceFrame = () => ({
			elementId: "element",
			sourcePtsUs: 480_000,
			elementLocalTime: 0,
		});
		const service = createOnlineCalibrationService(fixture.editor, {
			loadNativeInvoke: noNative,
			getProvider: () =>
				provider(() => ({
					async run(request) {
						requests.push(request);
						return result();
					},
				})),
		});
		await service.start("element");
		expect(requests[0].sourceTime).toBe(180_000);
	});

	test("reports stable availability reasons without running", async () => {
		const fixture = createEditorFixture();
		const missingProvider = createOnlineCalibrationService(fixture.editor, {
			loadNativeInvoke: noNative,
			getProvider: () => undefined,
		});
		expect(missingProvider.getAvailability("element")).toEqual({
			enabled: false,
			reason: "provider-unavailable",
		});
		expect(missingProvider.getAvailability("missing")).toEqual({
			enabled: false,
			reason: "no-element",
		});
		const uncalibrated = createEditorFixture();
		uncalibrated.editor.media.getAssets()[0].gyro = {};
		const service = createOnlineCalibrationService(uncalibrated.editor, {
			loadNativeInvoke: noNative,
			getProvider: () => provider(() => ({ run: async () => result() })),
		});
		expect(service.getAvailability("element")).toEqual({
			enabled: false,
			reason: "missing-source-calibration",
		});
		await service.start("element");
		expect(uncalibrated.updates).toEqual([]);
	});

	test("a project switch while solving discards the result", async () => {
		const fixture = createEditorFixture();
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const service = createOnlineCalibrationService(fixture.editor, {
			loadNativeInvoke: noNative,
			getProvider: () =>
				provider(() => ({
					async run() {
						started.resolve();
						await gate.promise;
						return result();
					},
				})),
		});
		const run = service.start("element");
		await started.promise;
		expect(service.getAvailability("element")).toEqual({
			enabled: false,
			reason: "busy",
		});
		fixture.setProjectId("other-project");
		gate.resolve();
		await run;
		expect(fixture.updates).toEqual([]);
		expect(fixture.marks).toEqual([]);
		expect(fixture.cancels).toHaveLength(1);
		expect(service.getState().status).toBe("cancelled");
	});

	test("a session change while solving discards the result", async () => {
		const fixture = createEditorFixture();
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const service = createOnlineCalibrationService(fixture.editor, {
			loadNativeInvoke: noNative,
			getProvider: () =>
				provider(() => ({
					async run() {
						started.resolve();
						await gate.promise;
						return result();
					},
				})),
		});
		const run = service.start("element");
		await started.promise;
		fixture.setSession("two");
		gate.resolve();
		await run;
		expect(fixture.updates).toEqual([]);
		expect(fixture.cancels).toHaveLength(1);
	});

	test("provider failure publishes nothing", async () => {
		const fixture = createEditorFixture();
		const service = createOnlineCalibrationService(fixture.editor, {
			loadNativeInvoke: noNative,
			getProvider: () =>
				provider(() => ({
					async run() {
						throw new Error("provider failed");
					},
				})),
		});
		await service.start("element");
		expect(fixture.updates).toEqual([]);
		expect(fixture.marks).toEqual([]);
		expect(fixture.cancels).toHaveLength(1);
		expect(service.getState()).toMatchObject({
			status: "failed",
			error: "provider failed",
		});
	});

	test("reset removes the project result through the same metadata path", async () => {
		const previous = {
			version: 1 as const,
			calibration: sourceCalibration,
			sourceTime: 0,
			algorithmId: "previous/v1",
			updatedAt: 1,
		};
		const fixture = createEditorFixture({ online: previous });
		const service = createOnlineCalibrationService(fixture.editor, {
			loadNativeInvoke: noNative,
			getProvider: () => undefined,
		});
		await service.reset("media");
		expect(fixture.updates).toHaveLength(1);
		expect(fixture.updates[0]).toMatchObject({
			projectId: "project",
			mediaId: "media",
		});
		expect(
			Object.hasOwn(fixture.updates[0].patch, "onlinePanoramaCalibration"),
		).toBe(true);
		expect(fixture.updates[0].patch.onlinePanoramaCalibration).toBeUndefined();
		expect(service.getState()).toMatchObject({
			status: "reset",
			mediaId: "media",
		});
	});
});
