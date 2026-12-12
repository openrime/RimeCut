import { describe, expect, mock, test } from "bun:test";
import type { TScene } from "@/lib/timeline/types";
import type { MediaAsset } from "@/lib/media/types";
import {
	collectTemplateMedia,
	extractAssets,
} from "@/lib/templates/extract-assets";

function fileAsset(
	id: string,
	type: "image" | "video" | "audio",
	content: string,
	overrides?: Partial<MediaAsset>,
): MediaAsset {
	const file = new File([content], `${id}.bin`, {
		type: `${type}/x-fixture`,
	});
	return {
		id,
		name: `${id}-source.${type === "video" ? "mp4" : type}`,
		type,
		size: file.size,
		lastModified: 0,
		source: { kind: "file", file },
		...overrides,
	} as MediaAsset;
}

function sceneWith(...elements: unknown[]): TScene {
	const videos = elements.filter(
		(e) => !!e && typeof e === "object" && "mediaId" in e,
	);
	const uploadAudio = elements.filter(
		(e): e is Record<string, unknown> =>
			!!e &&
			typeof e === "object" &&
			"sourceType" in e &&
			e.sourceType === "upload",
	);
	const libraryAudio = elements.filter(
		(e): e is Record<string, unknown> =>
			!!e &&
			typeof e === "object" &&
			"sourceType" in e &&
			e.sourceType === "library",
	);
	return {
		id: "scene-1",
		name: "Scene",
		isMain: true,
		bookmarks: [],
		tracks: {
			main: {
				id: "track-main",
				type: "video",
				elements: videos as never[],
			},
			overlay: [],
			audio: [
				{
					id: "track-audio",
					type: "audio" as const,
					elements: [...uploadAudio, ...libraryAudio] as never[],
				},
			],
		},
	} as unknown as TScene;
}

describe("collectTemplateMedia", () => {
	test("collects video/image mediaIds and upload audio, skips library audio", () => {
		const scene = sceneWith(
			{ id: "v1", type: "video", mediaId: "m-video", name: "Hero" },
			{ id: "i1", type: "image", mediaId: "m-image", name: "Logo" },
			{
				id: "a1",
				type: "audio",
				sourceType: "upload",
				mediaId: "m-audio",
				name: "VO",
			},
			{
				id: "a2",
				type: "audio",
				sourceType: "library",
				sourceUrl: "https://cdn/x.mp3",
				name: "BGM",
			},
		);
		const media = collectTemplateMedia(scene);
		expect(media.map((m) => m.id)).toEqual(["m-video", "m-image", "m-audio"]);
	});

	test("dedupes mediaIds shared by split clips", () => {
		const scene = sceneWith(
			{ id: "left", type: "video", mediaId: "m-video", name: "Hero (left)" },
			{ id: "right", type: "video", mediaId: "m-video", name: "Hero (right)" },
		);
		const media = collectTemplateMedia(scene);
		expect(media).toHaveLength(1);
		expect(media[0].id).toBe("m-video");
	});

	test("recurses into template-clip nested scenes", () => {
		const nested = sceneWith({
			id: "nv1",
			type: "video",
			mediaId: "m-nested",
			name: "Nested",
		});
		const scene = {
			...sceneWith(),
			tracks: {
				main: {
					id: "track-main",
					type: "video",
					elements: [
						{
							id: "tc1",
							type: "template-clip",
							templateScene: nested,
						},
					],
				},
				overlay: [],
				audio: [],
			},
		} as unknown as TScene;
		const media = collectTemplateMedia(scene);
		expect(media.map((m) => m.id)).toEqual(["m-nested"]);
	});
});

describe("extractAssets", () => {
	test("embeds small file-backed media as data URI with mediaId as asset id", async () => {
		const loader = mock(async (_p: string, id: string) =>
			id === "m-video"
				? fileAsset("m-video", "video", "video-bytes")
				: fileAsset(id, "image", "image-bytes"),
		);
		const scene = sceneWith(
			{ id: "v1", type: "video", mediaId: "m-video", name: "Hero" },
			{ id: "i1", type: "image", mediaId: "m-image", name: "Logo" },
		);

		const assets = await extractAssets({
			scene,
			projectId: "prj-1",
			loadMediaAsset: loader,
		});

		expect(assets).toHaveLength(2);
		const video = assets.find((a) => a.id === "m-video");
		expect(video?.type).toBe("video");
		expect(video?.placeholder).toBe(false);
		expect(video?.embedded).toStartWith("data:video/x-fixture;base64,");
		expect(video?.name).toBe("m-video-source.mp4");
		expect(loader).toHaveBeenCalledWith("prj-1", "m-video");
		expect(loader).toHaveBeenCalledWith("prj-1", "m-image");
	});

	test("preserves fisheye calibration metadata for template previews", async () => {
		const panoramic = {
			projection: "fisheye" as const,
			needsStitching: true,
			sourceDevice: "insta360" as const,
		};
		const gyro = {
			hasImu: true,
			dualLensCalibration: { projectionModel: "mei" },
		};
		const scene = sceneWith({
			id: "v1",
			type: "video",
			mediaId: "m-pano",
			name: "Panorama",
		});
		const assets = await extractAssets({
			scene,
			projectId: "prj-1",
			loadMediaAsset: async () =>
				fileAsset("m-pano", "video", "video-bytes", {
					panoramic,
					gyro,
				}),
		});
		expect(assets[0].panoramic).toEqual(panoramic);
		expect(assets[0].gyro).toEqual(gyro);
	});

	test("records durable OPFS origin for files above the embed threshold", async () => {
		const loader = mock(async () =>
			fileAsset("m-big", "video", "x".repeat(10), {
				url: "blob:display-url",
			}),
		);
		const scene = sceneWith({
			id: "v1",
			type: "video",
			mediaId: "m-big",
			name: "Big",
		});

		const assets = await extractAssets({
			scene,
			projectId: "prj-1",
			loadMediaAsset: loader,
			embedThresholdBytes: 4,
		});

		expect(assets).toHaveLength(1);
		expect(assets[0].embedded).toBeUndefined();
		// Session-scoped display URL stays for same-session use...
		expect(assets[0].url).toBe("blob:display-url");
		// ...but the durable OPFS origin outlives the session.
		expect(assets[0].sourceProjectId).toBe("prj-1");
		expect(assets[0].placeholder).toBe(false);
	});

	test("packs non-file (native-path) media bytes via readBlob", async () => {
		const loader = mock(async (_p: string, id: string) =>
			id === "m-native"
				? ({
						id: "m-native",
						name: "native.mov",
						type: "video",
						size: 1000,
						lastModified: 0,
						source: { kind: "native-path", path: "/media/native.mov" },
					} as unknown as MediaAsset)
				: null,
		);
		const readBlob = mock(async (source: unknown) => {
			if (
				!!source &&
				typeof source === "object" &&
				"kind" in source &&
				source.kind === "native-path"
			) {
				return new File(["native-video-bytes"], "native.mov", {
					type: "video/quicktime",
				});
			}
			throw new Error("unreadable source");
		});
		const scene = sceneWith(
			{ id: "v1", type: "video", mediaId: "m-native", name: "Native" },
			{ id: "v2", type: "video", mediaId: "m-missing", name: "Gone" },
		);

		const assets = await extractAssets({
			scene,
			projectId: "prj-1",
			loadMediaAsset: loader,
			readBlob,
		});

		// Readable native source: embedded like any small file.
		const native = assets.find((a) => a.id === "m-native");
		expect(native?.placeholder).toBe(false);
		expect(native?.embedded).toStartWith("data:video/quicktime;base64,");
		// Unresolvable reference: still a placeholder.
		const missing = assets.find((a) => a.id === "m-missing");
		expect(missing?.placeholder).toBe(true);
		expect(missing?.name).toBe("Gone");
	});

	test("keeps native media as a durable reference when readBlob fails", async () => {
		const loader = mock(
			async () =>
				({
					id: "m-native",
					name: "native.mov",
					type: "video",
					size: 1000,
					lastModified: 0,
					source: { kind: "native-path", path: "/media/native.mov" },
				}) as unknown as MediaAsset,
		);
		const readBlob = mock(async () => {
			throw new Error("asset localhost unreachable");
		});
		const scene = sceneWith({
			id: "v1",
			type: "video",
			mediaId: "m-native",
			name: "Native",
		});

		const assets = await extractAssets({
			scene,
			projectId: "prj-1",
			loadMediaAsset: loader,
			readBlob,
		});

		// Unreadable bytes no longer demote the asset to a placeholder: the
		// durable reference survives so export/import can still stream the
		// bytes ranged from the origin project.
		expect(assets).toHaveLength(1);
		expect(assets[0].placeholder).toBe(false);
		expect(assets[0].sourceProjectId).toBe("prj-1");
	});

	test("never reads bytes of native media over the embed threshold", async () => {
		const loader = mock(
			async () =>
				({
					id: "m-huge",
					name: "panorama.insv",
					type: "video",
					size: 8 * 1024 * 1024 * 1024,
					lastModified: 0,
					source: { kind: "app-container-path", path: "C:/media/p.insv" },
				}) as unknown as MediaAsset,
		);
		const readBlob = mock(async () => {
			throw new Error("must not be called for multi-GB sources");
		});
		const scene = sceneWith({
			id: "v1",
			type: "video",
			mediaId: "m-huge",
			name: "Pano",
		});

		const assets = await extractAssets({
			scene,
			projectId: "prj-1",
			loadMediaAsset: loader,
			readBlob,
		});

		// The guard must fire on the declared size BEFORE any byte read.
		expect(readBlob).not.toHaveBeenCalled();
		expect(assets[0].placeholder).toBe(false);
		expect(assets[0].sourceProjectId).toBe("prj-1");
		expect(assets[0].size).toBe(8 * 1024 * 1024 * 1024);
	});
});
