import { afterEach, expect, spyOn, test } from "bun:test";
import {
	createInMemoryEngine,
	type ProjectDocument,
} from "@rimecut/api/headless/host";
import { mt, videoElement, sceneWithTracks } from "@/test-utils/factories";
import { IndexedDBAdapter } from "@/services/storage/indexeddb-adapter";
import { OPFSAdapter } from "@/services/storage/opfs-adapter";
import { storageService } from "@/services/storage/service";
import type {
	FrameDescriptor,
	TextureUploadDescriptor,
} from "@/services/renderer/compositor/types";
import {
	createHeadlessWorkerHandler,
	type HeadlessWorkerScope,
} from "./worker-adapter";

const originalImage = Object.getOwnPropertyDescriptor(globalThis, "Image");
const originalBitmap = Object.getOwnPropertyDescriptor(
	globalThis,
	"createImageBitmap",
);
afterEach(() => {
	if (originalImage) Object.defineProperty(globalThis, "Image", originalImage);
	else Reflect.deleteProperty(globalThis, "Image");
	if (originalBitmap)
		Object.defineProperty(globalThis, "createImageBitmap", originalBitmap);
	else Reflect.deleteProperty(globalThis, "createImageBitmap");
});

for (const kind of ["native-path", "app-container-path"] as const) {
	test(`worker renders a ${kind} PNG on its first requested frame`, async () => {
		Reflect.deleteProperty(globalThis, "Image");
		const bitmap = { width: 64, height: 32, close() {} } as ImageBitmap;
		Object.defineProperty(globalThis, "createImageBitmap", {
			configurable: true,
			value: async () => bitmap,
		});
		const locator = `http://asset.localhost/${kind}/still.png`;
		const fetchImage = spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: RequestInfo | URL) => {
					if (String(input) !== locator)
						throw new Error("Future image unavailable");
					await Promise.resolve();
					return new Response(
						new Blob([new Uint8Array([1])], { type: "image/png" }),
					);
				},
				{ preconnect: globalThis.fetch.preconnect },
			),
		);
		const image = {
			...videoElement({ id: `image-${kind}`, mediaId: `still-${kind}` }),
			type: "image" as const,
		};
		const scene = sceneWithTracks({});
		scene.tracks.main.elements.push(image);
		const futureImage = {
			...image,
			id: `future-${kind}`,
			mediaId: `future-${kind}`,
			startTime: mt(10),
		};
		scene.tracks.main.elements.push(futureImage);
		const document: ProjectDocument = {
			projectId: `image-project-${kind}`,
			schemaVersion: 2,
			revision: { counter: 0, hash: "0".repeat(64) },
			metadata: {
				title: "PNG",
				createdAtMs: 0,
				updatedAtMs: 0,
				host: { platform: "web", appVersion: "0.4.0" },
			},
			providers: {},
			timeline: {
				durationMicroseconds: 1_000_000,
				frameRateNumerator: 30,
				frameRateDenominator: 1,
				sampleRate: 48000,
				channels: 2,
			},
			scenes: [
				{
					sceneId: scene.id,
					ownerFeatureId: "rimecut.timeline",
					payloadSchemaVersion: 1,
					payloadHash: "0".repeat(64),
					payload: scene as unknown as Readonly<Record<string, unknown>>,
				},
			],
			renderSettings: {
				width: 64,
				height: 32,
				background: { type: "color", color: "#000000" },
			},
		};
		const responses: Array<{
			id?: number;
			ok?: boolean;
			value?: unknown;
			error?: unknown;
		}> = [];
		const scope: HeadlessWorkerScope = {
			onmessage: null,
			postMessage: (response) => {
				if (response.kind === "response") responses.push(response);
			},
		};
		let rendered:
			| { frame: FrameDescriptor; textures: TextureUploadDescriptor[] }
			| undefined;
		const cleanup = createHeadlessWorkerHandler(scope, createInMemoryEngine(), {
			createCompositor: () => ({
				initialize: async () => undefined,
				provider: () => ({}) as never,
				dispose: async () => undefined,
				render: async (frame, textures) => {
					rendered = { frame, textures };
					return true;
				},
			}),
		});
		let nextId = 0;
		const send = async (method: string, payload: unknown) => {
			const id = ++nextId;
			await scope.onmessage?.({
				data: { id, method, payload },
			} as MessageEvent);
			const response = responses.find((response) => response.id === id);
			expect(response?.ok, String(response?.error)).toBe(true);
			return response?.value;
		};
		try {
			const opened = (await send("openSession", { document })) as {
				sessionId: string;
			};
			const sessionId = opened.sessionId;
			await send("attachSurface", {
				sessionId,
				surface: {
					surfaceId: "preview",
					kind: "offscreen-canvas",
					width: 64,
					height: 32,
					version: 1,
				},
				canvas: {} as OffscreenCanvas,
			});
			await send("openMedia", {
				sessionId,
				source: {
					mediaId: image.mediaId,
					kind,
					locator,
					telemetry: {
						name: "still.png",
						type: "image",
						width: 64,
						height: 32,
					},
				},
			});
			await send("openMedia", {
				sessionId,
				source: {
					mediaId: futureImage.mediaId,
					kind,
					locator: `${locator}?future`,
					telemetry: {
						name: "future.png",
						type: "image",
						width: 64,
						height: 32,
					},
				},
			});
			await send("render", {
				sessionId,
				surfaceId: "preview",
				sceneId: scene.id,
				timeMicroseconds: 0,
				width: 64,
				height: 32,
				sources: [{ mediaId: image.mediaId }, { mediaId: futureImage.mediaId }],
			});
			expect(fetchImage).toHaveBeenCalledWith(locator);
			const imageTextures = rendered?.textures.filter(
				(texture) => texture.kind === "external",
			);
			expect(imageTextures).toHaveLength(1);
			expect(imageTextures?.[0]).toMatchObject({
				kind: "external",
				width: 64,
				height: 32,
				source: bitmap,
			});
			await send("dispose", sessionId);
		} finally {
			await cleanup();
			fetchImage.mockRestore();
		}
	});
}

test("worker renders a freeze-frame pool image before its openMedia lands", async () => {
	Reflect.deleteProperty(globalThis, "Image");
	const bitmap = { width: 64, height: 32, close() {} } as ImageBitmap;
	Object.defineProperty(globalThis, "createImageBitmap", {
		configurable: true,
		value: async () => bitmap,
	});
	const projectId = "freeze-hydration-project";
	const assetId = "freeze-pool-image";
	const fetchedUrls = new Set<string>();
	const fetchImage = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: RequestInfo | URL) => {
				const url = String(input);
				// loadMediaAsset regenerates the object URL; only fetch that.
				if (!url.startsWith("blob:"))
					throw new Error(`unexpected fetch: ${url}`);
				fetchedUrls.add(url);
				await Promise.resolve();
				return new Response(
					new Blob([new Uint8Array([1])], { type: "image/png" }),
				);
			},
			{ preconnect: globalThis.fetch.preconnect },
		),
	);
	const image = {
		...videoElement({ id: "freeze-image", mediaId: assetId }),
		type: "image" as const,
	};
	const scene = sceneWithTracks({});
	scene.tracks.main.elements.push(image);
	const document: ProjectDocument = {
		projectId,
		schemaVersion: 2,
		revision: { counter: 0, hash: "0".repeat(64) },
		metadata: {
			title: "Freeze",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "0.4.0" },
		},
		providers: {},
		timeline: {
			durationMicroseconds: 1_000_000,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48000,
			channels: 2,
		},
		scenes: [
			{
				sceneId: scene.id,
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: "0".repeat(64),
				payload: scene as unknown as Readonly<Record<string, unknown>>,
			},
		],
		renderSettings: {
			width: 64,
			height: 32,
			background: { type: "color", color: "#000000" },
		},
	};
	const responses: Array<{
		id?: number;
		ok?: boolean;
		value?: unknown;
		error?: unknown;
	}> = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage: (response) => {
			if (response.kind === "response") responses.push(response);
		},
	};
	let rendered:
		| { frame: FrameDescriptor; textures: TextureUploadDescriptor[] }
		| undefined;
	const storedFiles = new Map<string, File>();
	const storedMetadata = new Map<string, unknown>();
	const readMeta = spyOn(IndexedDBAdapter.prototype, "get").mockImplementation(
		async (id: string) =>
			storedMetadata.has(id) ? structuredClone(storedMetadata.get(id)) : null,
	);
	const writeMeta = spyOn(IndexedDBAdapter.prototype, "set").mockImplementation(
		async (id: string, value: unknown) => {
			storedMetadata.set(id, structuredClone(value));
		},
	);
	const listMeta = spyOn(IndexedDBAdapter.prototype, "list").mockImplementation(
		async () => [...storedMetadata.keys()],
	);
	const readFile = spyOn(OPFSAdapter.prototype, "get").mockImplementation(
		async (id: string) => storedFiles.get(id) ?? null,
	);
	const writeFile = spyOn(OPFSAdapter.prototype, "set").mockImplementation(
		async (id: string, file: File) => {
			storedFiles.set(id, file);
		},
	);
	await storageService.saveMediaAsset({
		projectId,
		mediaAsset: {
			id: assetId,
			name: "Freeze.png",
			type: "image",
			size: 4,
			lastModified: 0,
			source: {
				kind: "file",
				file: new File([new Uint8Array([1])], "Freeze.png", {
					type: "image/png",
				}),
			},
			url: "blob:saved",
			width: 64,
			height: 32,
		},
	});
	const cleanup = createHeadlessWorkerHandler(scope, createInMemoryEngine(), {
		createCompositor: () => ({
			initialize: async () => undefined,
			provider: () => ({}) as never,
			dispose: async () => undefined,
			render: async (frame, textures) => {
				rendered = { frame, textures };
				return true;
			},
		}),
	});
	let nextId = 0;
	const send = async (method: string, payload: unknown) => {
		const id = ++nextId;
		await scope.onmessage?.({ data: { id, method, payload } } as MessageEvent);
		const response = responses.find((response) => response.id === id);
		expect(response?.ok, String(response?.error)).toBe(true);
		return response?.value;
	};
	try {
		const opened = (await send("openSession", { document })) as {
			sessionId: string;
		};
		const sessionId = opened.sessionId;
		await send("attachSurface", {
			sessionId,
			surface: {
				surfaceId: "preview",
				kind: "offscreen-canvas",
				width: 64,
				height: 32,
				version: 1,
			},
			canvas: {} as OffscreenCanvas,
		});
		// Freeze-frame insertion saves the asset, then a render can arrive
		// before openMedia registers it in workerMediaSource.
		await send("render", {
			sessionId,
			surfaceId: "preview",
			sceneId: scene.id,
			timeMicroseconds: 0,
			width: 64,
			height: 32,
			sources: [
				{ mediaId: assetId, kind: "pool", locator: `${projectId}/${assetId}` },
			],
		});
		const hydrated = await storageService.loadMediaAsset({
			projectId,
			id: assetId,
		});
		expect(hydrated?.url).toBeTruthy();
		expect(fetchedUrls.size).toBeGreaterThan(0);
		const imageTextures = rendered?.textures.filter(
			(texture) => texture.kind === "external",
		);
		expect(imageTextures).toHaveLength(1);
		expect(imageTextures?.[0]).toMatchObject({
			kind: "external",
			width: 64,
			height: 32,
			source: bitmap,
		});
		await send("dispose", sessionId);
	} finally {
		await cleanup();
		readMeta.mockRestore();
		writeMeta.mockRestore();
		listMeta.mockRestore();
		readFile.mockRestore();
		writeFile.mockRestore();
		fetchImage.mockRestore();
	}
});

test("worker hydration never touches main-thread-only Tauri IPC for pool assets", async () => {
	const projectId = "freeze-native-path-project";
	const assetId = "freeze-native-image";
	// In a real Tauri Worker, `window.__TAURI_INTERNALS__` does not exist;
	// loadMediaAsset with forWorker must skip prepareWorkerSource and
	// createDisplayUrl for persisted native sources, and hydration must
	// not register an asset that cannot display in a Worker anyway.
	const storageMod = await import("@/services/storage/service");
	const calls: string[] = [];
	const load = spyOn(
		storageMod.storageService,
		"loadMediaAsset",
	).mockImplementation(async (args: { forWorker?: boolean }) => {
		calls.push(`load:${args.forWorker === true}`);
		return {
			id: assetId,
			name: "native.png",
			type: "image",
			size: 4,
			lastModified: 0,
			width: 64,
			height: 32,
			source: { kind: "native-path", path: "C:\\media\\native.png" },
		};
	});
	const responses: Array<{
		id?: number;
		ok?: boolean;
		value?: unknown;
		error?: unknown;
	}> = [];
	const scope: HeadlessWorkerScope = {
		onmessage: null,
		postMessage: (response) => {
			if (response.kind === "response") responses.push(response);
		},
	};
	const scene = sceneWithTracks({});
	const document: ProjectDocument = {
		projectId,
		schemaVersion: 2,
		revision: { counter: 0, hash: "0".repeat(64) },
		metadata: {
			title: "Native",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "0.4.0" },
		},
		providers: {},
		timeline: {
			durationMicroseconds: 1_000_000,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48000,
			channels: 2,
		},
		scenes: [
			{
				sceneId: scene.id,
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: "0".repeat(64),
				payload: scene as unknown as Readonly<Record<string, unknown>>,
			},
		],
		renderSettings: {
			width: 64,
			height: 32,
			background: { type: "color", color: "#000000" },
		},
	};
	const cleanup = createHeadlessWorkerHandler(scope, createInMemoryEngine(), {
		createCompositor: () => ({
			initialize: async () => undefined,
			provider: () => ({}) as never,
			dispose: async () => undefined,
			render: async () => true,
		}),
	});
	let nextId = 0;
	const send = async (method: string, payload: unknown) => {
		const id = ++nextId;
		await scope.onmessage?.({ data: { id, method, payload } } as MessageEvent);
		return responses.find((response) => response.id === id);
	};
	try {
		await send("openSession", { document });
		const opened = responses[0]?.value as { sessionId: string };
		await send("render", {
			sessionId: opened.sessionId,
			surfaceId: "preview",
			sceneId: scene.id,
			timeMicroseconds: 0,
			width: 64,
			height: 32,
			sources: [
				{ mediaId: assetId, kind: "pool", locator: `${projectId}/${assetId}` },
			],
		});
		// loadMediaAsset was asked in worker mode, and the native-path asset
		// was NOT registered (no display URL exists in a Worker).
		expect(calls).toEqual(["load:true"]);
	} finally {
		await cleanup();
		load.mockRestore();
	}
});
