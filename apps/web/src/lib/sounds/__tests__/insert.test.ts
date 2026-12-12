import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	mock,
	spyOn,
} from "bun:test";
import {
	freesoundDownloadKey,
	freesoundMediaAssetId,
	insertFreesoundIntoTimeline,
	SoundAlreadyDownloadingError,
} from "../insert";
import type { SoundEffect } from "@/lib/sounds/types";
import type { MediaAsset } from "@/lib/media/types";
import { useDownloadTracker } from "@/stores/download-tracker";
import { ZERO_MEDIA_TIME } from "@/lib/wasm/media-time";
import type { EditorCore } from "@/core";

const SAMPLE_SOUND: SoundEffect = {
	id: 42,
	name: "Thunder crack",
	description: "A booming clap of thunder",
	url: "https://freesound.org/people/who/sounds/42/",
	previewUrl: "https://cdn.freesound.org/previews/42/42_who-hq.mp3",
	downloadUrl: undefined,
	duration: 12.3,
	filesize: 0,
	type: "wav",
	channels: 2,
	bitrate: 128,
	bitdepth: 16,
	samplerate: 44100,
	username: "who",
	tags: ["thunder", "storm"],
	license: "Creative Commons 0",
	created: "2020-01-01T00:00:00Z",
	downloads: 100,
	rating: 4.5,
	ratingCount: 20,
};

interface FakeEditorState {
	fetchCalls: number;
	assets: MediaAsset[];
	insertedElements: unknown[];
	playheadTime: number;
	failMediaSave: boolean;
	failFetch: boolean;
}

function makeFakeEditor(state: FakeEditorState) {
	return {
		project: {
			getActive: () => ({
				metadata: { id: "proj-1" },
			}),
		},
		media: {
			getAssets: () => state.assets,
			addMediaAsset: async ({ asset }: { asset: MediaAsset }) => {
				if (state.failMediaSave) return null;
				state.assets = [...state.assets, asset];
				return asset;
			},
		},
		playback: {
			getCurrentTime: () => state.playheadTime,
		},
		timeline: {
			insertElement: ({ element }: { element: unknown }) => {
				state.insertedElements.push(element);
			},
		},
	};
}

function mockFetchOnce(state: FakeEditorState): void {
	spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async () => {
				state.fetchCalls++;
				if (state.failFetch) return new Response(null, { status: 500 });
				return new Response(
					new Blob([new Uint8Array(64)], { type: "audio/mpeg" }),
					{ status: 200 },
				);
			},
			{ preconnect: globalThis.fetch.preconnect },
		),
	);
}

describe("insertFreesoundIntoTimeline", () => {
	let state: FakeEditorState;

	beforeEach(() => {
		state = {
			fetchCalls: 0,
			assets: [],
			insertedElements: [],
			playheadTime: 0,
			failMediaSave: false,
			failFetch: false,
		};
		useDownloadTracker.setState({ downloads: [] });
		mockFetchOnce(state);
	});
	afterEach(() => mock.restore());

	it("materializes the sound as a project MediaAsset on first insert", async () => {
		const editor = makeFakeEditor(state) as unknown as Parameters<
			typeof insertFreesoundIntoTimeline
		>[0]["editor"];

		const result = await insertFreesoundIntoTimeline({
			editor,
			sound: SAMPLE_SOUND,
			startTimeSeconds: 0,
		});

		expect(state.fetchCalls).toBe(1);
		expect(state.assets).toHaveLength(1);
		const [asset] = state.assets;
		expect(asset.id).toBe(freesoundMediaAssetId({ soundId: SAMPLE_SOUND.id }));
		expect(asset.type).toBe("audio");
		expect(asset.hasAudio).toBe(true);
		expect(asset.name).toBe(`Freesound: ${SAMPLE_SOUND.name}`);
		expect(asset.freesound).toEqual({
			id: SAMPLE_SOUND.id,
			username: SAMPLE_SOUND.username,
			license: SAMPLE_SOUND.license,
			url: SAMPLE_SOUND.url,
			tags: SAMPLE_SOUND.tags,
		});
		expect(result.reusedExistingAsset).toBe(false);
		expect(result.mediaId).toBe(asset.id);
		expect(state.insertedElements).toHaveLength(1);
	});

	it("inserts an upload-typed audio element pointing at the MediaAsset", async () => {
		const editor = makeFakeEditor(state) as unknown as Parameters<
			typeof insertFreesoundIntoTimeline
		>[0]["editor"];
		await insertFreesoundIntoTimeline({
			editor,
			sound: SAMPLE_SOUND,
			startTimeSeconds: 0,
		});

		const [element] = state.insertedElements as Array<{
			type: string;
			sourceType: string;
			mediaId: string;
			duration: number;
			startTime: number;
		}>;
		expect(element.type).toBe("audio");
		expect(element.sourceType).toBe("upload");
		expect(element.mediaId).toBe(
			freesoundMediaAssetId({ soundId: SAMPLE_SOUND.id }),
		);
		expect(element.startTime).toBe(ZERO_MEDIA_TIME);
		expect(element.duration).toBeGreaterThan(0);
	});

	it("dedups: reusing an existing asset does NOT refetch", async () => {
		const editor = makeFakeEditor(state) as unknown as Parameters<
			typeof insertFreesoundIntoTimeline
		>[0]["editor"];
		await insertFreesoundIntoTimeline({
			editor,
			sound: SAMPLE_SOUND,
			startTimeSeconds: 0,
		});
		expect(state.fetchCalls).toBe(1);

		const result2 = await insertFreesoundIntoTimeline({
			editor,
			sound: SAMPLE_SOUND,
			startTimeSeconds: 1,
		});

		expect(state.fetchCalls).toBe(1); // no re-download
		expect(state.assets).toHaveLength(1); // no duplicate asset
		expect(state.insertedElements).toHaveLength(2); // but two timeline elements
		expect(result2.reusedExistingAsset).toBe(true);
	});

	it("throws SoundAlreadyDownloadingError on concurrent same-id inserts", async () => {
		const editor = makeFakeEditor(state) as unknown as Parameters<
			typeof insertFreesoundIntoTimeline
		>[0]["editor"];

		useDownloadTracker.getState().beginDownload({
			id: freesoundDownloadKey({ soundId: SAMPLE_SOUND.id }),
			label: "in-flight",
		});

		await expect(
			insertFreesoundIntoTimeline({
				editor,
				sound: SAMPLE_SOUND,
				startTimeSeconds: 0,
			}),
		).rejects.toBeInstanceOf(SoundAlreadyDownloadingError);
		expect(state.fetchCalls).toBe(0);
		expect(state.assets).toHaveLength(0);
	});

	it("releases the download tracker after success", async () => {
		const editor = makeFakeEditor(state) as unknown as Parameters<
			typeof insertFreesoundIntoTimeline
		>[0]["editor"];
		await insertFreesoundIntoTimeline({
			editor,
			sound: SAMPLE_SOUND,
			startTimeSeconds: 0,
		});
		const key = freesoundDownloadKey({ soundId: SAMPLE_SOUND.id });
		expect(useDownloadTracker.getState().isActive({ id: key })).toBe(false);
	});

	it("releases the download tracker after a fetch failure", async () => {
		state.failFetch = true;
		const editor = makeFakeEditor(state) as unknown as Parameters<
			typeof insertFreesoundIntoTimeline
		>[0]["editor"];
		await expect(
			insertFreesoundIntoTimeline({
				editor,
				sound: SAMPLE_SOUND,
				startTimeSeconds: 0,
			}),
		).rejects.toThrow();
		const key = freesoundDownloadKey({ soundId: SAMPLE_SOUND.id });
		expect(useDownloadTracker.getState().isActive({ id: key })).toBe(false);
		expect(state.assets).toHaveLength(0);
		expect(state.insertedElements).toHaveLength(0);
	});

	it("awaits timeline insertion and propagates asynchronous commit failures", async () => {
		const fake = makeFakeEditor(state);
		// The fixture implements the editor surface consumed by this helper.
		const editor = fake as unknown as EditorCore;
		await insertFreesoundIntoTimeline({
			editor,
			sound: SAMPLE_SOUND,
			startTimeSeconds: 0,
		});
		let release!: () => void;
		let markStarted!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		fake.timeline.insertElement = async () => {
			markStarted();
			await gate;
		};
		let settled = false;
		const work = insertFreesoundIntoTimeline({
			editor,
			sound: SAMPLE_SOUND,
			startTimeSeconds: 1,
		}).then((result) => {
			settled = true;
			return result;
		});
		await started;
		await Promise.resolve();
		expect(settled).toBe(false);
		expect(
			useDownloadTracker
				.getState()
				.isActive({ id: freesoundDownloadKey({ soundId: SAMPLE_SOUND.id }) }),
		).toBe(true);
		release();
		await work;
		fake.timeline.insertElement = async () => {
			await Promise.resolve();
			throw new Error("Timeline commit failed");
		};
		await expect(
			insertFreesoundIntoTimeline({
				editor,
				sound: SAMPLE_SOUND,
				startTimeSeconds: 2,
			}),
		).rejects.toThrow("Timeline commit failed");
		expect(
			useDownloadTracker
				.getState()
				.isActive({ id: freesoundDownloadKey({ soundId: SAMPLE_SOUND.id }) }),
		).toBe(false);
	});
});

describe("freesoundMediaAssetId", () => {
	it("returns a stable id per Freesound sound id", () => {
		expect(freesoundMediaAssetId({ soundId: 42 })).toBe("freesound-42");
		expect(freesoundMediaAssetId({ soundId: 42 })).toBe(
			freesoundMediaAssetId({ soundId: 42 }),
		);
		expect(freesoundMediaAssetId({ soundId: 42 })).not.toBe(
			freesoundMediaAssetId({ soundId: 43 }),
		);
	});
});
