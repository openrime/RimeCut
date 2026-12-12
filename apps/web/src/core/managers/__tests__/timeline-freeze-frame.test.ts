import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { EditorCore } from "@/core";
import { TimelineManager } from "../timeline-manager";
import { MediaManager } from "../media-manager";
import { ScenesManager } from "../scenes-manager";
import { CommandManager } from "../commands";
import { SelectionManager } from "../selection-manager";
import { createHeadlessProjectAdapter } from "../headless-project-adapter";
import * as capture from "@/lib/media/capture-freeze-frame";
import * as thumbnails from "@/lib/media/image-thumbnail";
import {
	mt,
	sceneWithTracks,
	videoElement,
	videoTrack,
} from "@/test-utils/factories";
import type { MediaAsset } from "@/lib/media/types";
import { markSourceValidated } from "@/lib/media/media-admission";
import { storageService } from "@/services/storage/service";
import type {
	ProjectCommand,
	ProjectDocument,
	ProjectTransactionOutcome,
	ProjectTransactionPayload,
} from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import {
	executeProjectTransactionJson,
	reapplyProjectDocumentDeltaJson,
} from "rimecut-wasm";

afterEach(() => mock.restore());

async function fixture(
	sourceTrack: "main" | "overlay" = "main",
	ripple = false,
) {
	const source = {
		kind: "file" as const,
		file: new File(["video"], "source.mp4", { type: "video/mp4" }),
	};
	markSourceValidated(source);
	const video = videoElement({
		id: "video",
		mediaId: "media",
		trimStart: mt(2),
		duration: mt(10),
	});
	const active = sceneWithTracks({
		mainElements: sourceTrack === "main" ? [video] : [],
		overlayTracks: [
			videoTrack({ id: "above" }),
			...(sourceTrack === "overlay"
				? [videoTrack({ id: "source", elements: [video] })]
				: []),
		],
	});
	const document: ProjectDocument = {
		projectId: "project",
		schemaVersion: 2,
		revision: { counter: 0, hash: "0".repeat(64) },
		metadata: {
			title: "Freeze",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "test" },
		},
		providers: {},
		media: [
			{
				mediaId: "media",
				descriptorVersion: 1,
				metadata: { type: "video", name: "source.mp4" },
			},
		],
		currentSceneId: active.id,
		timeline: {
			durationMicroseconds: 10000000,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48000,
			channels: 2,
		},
		scenes: [
			{
				sceneId: active.id,
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: "0".repeat(64),
				payload: {
					...active,
					isMain: true,
					order: 0,
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
				},
			},
		],
	};
	const commands: ProjectCommand[] = [];
	const session = await createInMemoryEngine({
		projectTransactionExecutor: async (draft, payload) =>
			JSON.parse(
				executeProjectTransactionJson(
					JSON.stringify(draft),
					JSON.stringify(payload),
				),
			) as ProjectTransactionOutcome,
		projectTransactionHistoryExecutor: async (draft, delta, direction) =>
			JSON.parse(
				reapplyProjectDocumentDeltaJson(
					JSON.stringify(draft),
					JSON.stringify(delta),
					direction,
				),
			) as ProjectTransactionOutcome,
	}).openSession({ document });
	const apply = session.apply.bind(session);
	session.apply = (command) => {
		commands.push(structuredClone(command));
		return apply(command);
	};
	const adapter = createHeadlessProjectAdapter(session);
	let project = {
		metadata: { id: "project", name: "Freeze" },
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 1920, height: 1080 },
		},
	};
	const editor = Object.create(null) as EditorCore;
	Object.assign(editor, {
		project: {
			getActive: () => project,
			getActiveOrNull: () => project,
			setActiveProject: ({ project: value }: { project: typeof project }) => {
				project = value;
			},
		},
		save: { markDirty: () => undefined },
		playback: { getCurrentTime: () => mt(0.5), pause: mock(), seek: mock() },
	});
	const scenes = new ScenesManager(editor);
	Object.assign(editor, {
		scenes,
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
	});
	scenes.initializeScenes({ scenes: [active], currentSceneId: active.id });
	scenes.attachHeadlessSession(adapter);
	const media = new MediaManager(editor);
	media.setAssets({
		assets: [
			{
				id: "media",
				name: "source.mp4",
				type: "video",
				size: source.file.size,
				lastModified: 0,
				source,
				url: "blob:source",
			},
		],
	});
	media.attachHeadlessSession(adapter);
	Object.assign(editor, { media });
	const stored = new Map<string, MediaAsset>(
		editor.media.getAssets().map((asset) => [asset.id, asset]),
	);
	const load = spyOn(storageService, "loadMediaAsset").mockImplementation(
		async ({ id }) => stored.get(id) ?? null,
	);
	const save = spyOn(storageService, "saveMediaAsset").mockImplementation(
		async ({ mediaAsset }) => {
			stored.set(mediaAsset.id, mediaAsset);
		},
	);
	const remove = spyOn(storageService, "deleteMediaAsset").mockImplementation(
		async ({ id }) => {
			stored.delete(id);
		},
	);
	const timeline = new TimelineManager(editor);
	Object.assign(editor, { timeline });
	editor.command.isRippleEnabled = ripple;
	const trackId = sourceTrack === "main" ? active.tracks.main.id : "source";
	editor.selection.setSelectedElements({
		elements: [{ trackId, elementId: video.id }],
	});
	return {
		editor,
		session,
		adapter,
		commands,
		timeline,
		active,
		source,
		trackId,
		stored,
		save,
		remove,
		project,
		changeTracks: () =>
			scenes.updateSceneTracks({
				tracks: { ...scenes.getActiveScene().tracks },
			}),
		dispose: async () => {
			media.attachHeadlessSession(null);
			scenes.attachHeadlessSession(null);
			await session.dispose();
			save.mockRestore();
			remove.mockRestore();
			load.mockRestore();
		},
	};
}

for (const sourceTrack of ["main", "overlay"] as const) {
	for (const time of [0, 4, 10]) {
		for (const ripple of [false, true]) {
			test(`freeze ${sourceTrack} at ${time}s atomically publishes media/track/image with ripple=${ripple}`, async () => {
				const fx = await fixture(sourceTrack, ripple);
				try {
					const captured = spyOn(
						capture,
						"captureFreezeFrame",
					).mockResolvedValue(new Blob(["png"]));
					spyOn(thumbnails, "generateImageThumbnailFromBlob").mockResolvedValue(
						{ thumbnailUrl: "thumb", width: 1920, height: 1080 },
					);
					const before = await fx.session.snapshot();
					const beforeTracks = structuredClone(
						fx.editor.scenes.getActiveScene().tracks,
					);
					const previousSelection = fx.editor.selection.getSnapshot();
					const imageId = await fx.timeline.freezeFrame({
						trackId: fx.trackId,
						elementId: "video",
						time: mt(time),
					});
					expect(captured.mock.calls[0]?.[0].time).toBe(
						time === 10 ? mt(10 - 1 / 30) : mt(time),
					);
					expect(fx.commands).toHaveLength(1);
					const command = fx.commands[0];
					if (command.kind !== "project.transaction")
						throw new Error("missing transaction");
					const payload = command.payload as ProjectTransactionPayload;
					expect(payload.operations.map((operation) => operation.op)).toEqual([
						"media.import",
						"scene.edit-timeline",
					]);
					const tracks = fx.editor.scenes.getActiveScene().tracks;
					const newTrack = tracks.overlay.find(
						(track) => !beforeTracks.overlay.some((old) => old.id === track.id),
					);
					if (!newTrack) throw new Error("missing freeze track");
					expect(newTrack.elements).toHaveLength(1);
					const image = newTrack.elements[0];
					expect(image).toMatchObject({
						id: imageId,
						type: "image",
						startTime: mt(time),
						duration: mt(5),
						trimStart: 0,
						trimEnd: 0,
					});
					expect({
						...tracks,
						overlay: tracks.overlay.filter((track) => track.id !== newTrack.id),
					}).toEqual(beforeTracks);
					expect(
						tracks.overlay.findIndex((track) => track.id === newTrack.id),
					).toBe(
						sourceTrack === "main"
							? beforeTracks.overlay.length
							: beforeTracks.overlay.findIndex(
									(track) => track.id === fx.trackId,
								),
					);
					const imageAsset = fx.editor.media
						.getAssets()
						.find((asset) => asset.type === "image");
					if (!imageAsset) throw new Error("missing captured image resource");
					expect(image).toMatchObject({ mediaId: imageAsset.id });
					expect(fx.stored.get(imageAsset.id)?.source).toBe(imageAsset.source);
					expect(fx.editor.command.historyLength).toBe(1);
					expect(fx.editor.selection.getSelectedElements()).toEqual([
						{ trackId: newTrack.id, elementId: imageId },
					]);
					const applied = await fx.session.snapshot();
					expect(applied.media?.map((media) => media.mediaId)).toEqual([
						"media",
						imageAsset.id,
					]);
					expect(applied.revision.counter).toBe(before.revision.counter + 1);
					await fx.editor.command.undo();
					expect(fx.editor.scenes.getActiveScene().tracks).toEqual(
						beforeTracks,
					);
					expect(fx.editor.selection.getSnapshot()).toEqual(previousSelection);
					expect((await fx.session.snapshot()).media).toEqual(before.media);
					expect(fx.editor.media.getAssets().map((asset) => asset.id)).toEqual([
						"media",
					]);
					expect(fx.stored.get(imageAsset.id)?.source).toBe(imageAsset.source);
					await fx.editor.command.redo();
					expect(fx.editor.scenes.getActiveScene().tracks).toEqual(tracks);
					expect(
						fx.editor.media
							.getAssets()
							.find((asset) => asset.id === imageAsset.id)?.source,
					).toBe(imageAsset.source);
					expect(fx.editor.selection.getSelectedElements()).toEqual([
						{ trackId: newTrack.id, elementId: imageId },
					]);
					const { revision: _revision, ...redone } =
						await fx.session.snapshot();
					const { revision: _appliedRevision, ...content } = applied;
					expect(redone).toEqual(content);
				} finally {
					await fx.dispose();
				}
			});
		}
	}
}

test("freeze rejects stale capture before browser bytes are committed", async () => {
	const fx = await fixture();
	try {
		let finish!: (blob: Blob) => void;
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		spyOn(capture, "captureFreezeFrame").mockImplementation(async () => {
			entered();
			return new Promise<Blob>((resolve) => {
				finish = resolve;
			});
		});
		spyOn(thumbnails, "generateImageThumbnailFromBlob").mockResolvedValue({
			thumbnailUrl: "thumb",
			width: 1920,
			height: 1080,
		});
		const pending = fx.timeline.freezeFrame({
			trackId: fx.active.tracks.main.id,
			elementId: "video",
		});
		await started;
		fx.changeTracks();
		finish(new Blob(["png"]));
		await expect(pending).rejects.toThrow("changed");
		expect(fx.commands).toHaveLength(0);
	} finally {
		await fx.dispose();
	}
});

test("late Session rejection cleans freeze bytes and leaves document, selection and history unchanged", async () => {
	const fx = await fixture();
	try {
		spyOn(capture, "captureFreezeFrame").mockResolvedValue(new Blob(["png"]));
		spyOn(thumbnails, "generateImageThumbnailFromBlob").mockResolvedValue({
			thumbnailUrl: "thumb",
			width: 1920,
			height: 1080,
		});
		const before = await fx.session.snapshot();
		const selection = fx.editor.selection.getSnapshot();
		const apply = fx.session.apply.bind(fx.session);
		fx.session.apply = (command) =>
			apply({ ...command, expectedRevision: before.revision.counter + 1 });
		await expect(
			fx.timeline.freezeFrame({ trackId: fx.trackId, elementId: "video" }),
		).rejects.toThrow();
		expect(await fx.session.snapshot()).toEqual(before);
		expect(fx.editor.selection.getSnapshot()).toEqual(selection);
		expect(fx.editor.command.historyLength).toBe(0);
		expect([...fx.stored.keys()]).toEqual(["media"]);
		expect(fx.editor.media.getAssets().map((asset) => asset.id)).toEqual([
			"media",
		]);
		expect(fx.remove).toHaveBeenCalledTimes(1);
	} finally {
		await fx.dispose();
	}
});

test("freeze storage failure cannot publish an image or history unit", async () => {
	const fx = await fixture();
	try {
		spyOn(capture, "captureFreezeFrame").mockResolvedValue(new Blob(["png"]));
		spyOn(thumbnails, "generateImageThumbnailFromBlob").mockResolvedValue({
			thumbnailUrl: "thumb",
			width: 1920,
			height: 1080,
		});
		fx.save.mockRejectedValue(new Error("storage unavailable"));
		const before = await fx.session.snapshot();
		await expect(
			fx.timeline.freezeFrame({ trackId: fx.trackId, elementId: "video" }),
		).rejects.toThrow("storage unavailable");
		expect(await fx.session.snapshot()).toEqual(before);
		expect(fx.commands).toHaveLength(0);
		expect(fx.editor.command.historyLength).toBe(0);
		expect([...fx.stored.keys()]).toEqual(["media"]);
	} finally {
		await fx.dispose();
	}
});

test("timeline changes while freeze bytes are saving cancel the entire captured intent", async () => {
	const fx = await fixture();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	try {
		spyOn(capture, "captureFreezeFrame").mockResolvedValue(new Blob(["png"]));
		spyOn(thumbnails, "generateImageThumbnailFromBlob").mockResolvedValue({
			thumbnailUrl: "thumb",
			width: 1920,
			height: 1080,
		});
		fx.save.mockImplementation(async ({ mediaAsset }) => {
			fx.stored.set(mediaAsset.id, mediaAsset);
			entered.resolve();
			await release.promise;
		});
		const before = await fx.session.snapshot();
		const pending = fx.timeline.freezeFrame({
			trackId: fx.trackId,
			elementId: "video",
		});
		await entered.promise;
		fx.changeTracks();
		release.resolve();
		await expect(pending).rejects.toThrow("Session changed");
		expect(await fx.session.snapshot()).toEqual(before);
		expect(fx.commands).toHaveLength(0);
		expect(fx.editor.command.historyLength).toBe(0);
		expect([...fx.stored.keys()]).toEqual(["media"]);
	} finally {
		release.resolve();
		await fx.dispose();
	}
});

test("opening a valid scene checkpoint twice leaves metadata, revision and history unchanged", async () => {
	const fx = await fixture();
	try {
		const before = await fx.session.snapshot();
		await fx.editor.scenes.repairScenes();
		expect(await fx.session.snapshot()).toEqual(before);
		await fx.editor.scenes.repairScenes();
		expect(await fx.session.snapshot()).toEqual(before);
		expect(fx.editor.command.historyLength).toBe(0);
	} finally {
		await fx.dispose();
	}
});
