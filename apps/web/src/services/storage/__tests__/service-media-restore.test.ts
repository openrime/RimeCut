import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from "bun:test";
import type { Mock } from "bun:test";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import * as mediaTelemetry from "@rimecut/media-telemetry";
import type { MediaAsset } from "@/lib/media/types";
import { IndexedDBAdapter } from "../indexeddb-adapter";
import { OPFSAdapter } from "../opfs-adapter";
import { StorageService } from "../service";

interface StorageHarness {
	storage: StorageService;
	readFile: Mock<OPFSAdapter["get"]>;
	writeFile: Mock<OPFSAdapter["set"]>;
	restore(): void;
}

function createStorageHarness(): StorageHarness {
	const metadata = new Map<string, unknown>();
	const files = new Map<string, File>();
	const readMetadata = spyOn(
		IndexedDBAdapter.prototype,
		"get",
	).mockImplementation(async (id) => structuredClone(metadata.get(id) ?? null));
	const writeMetadata = spyOn(
		IndexedDBAdapter.prototype,
		"set",
	).mockImplementation(async (id, value) => {
		metadata.set(id, structuredClone(value));
	});
	const readFile = spyOn(OPFSAdapter.prototype, "get").mockImplementation(
		async (id) => files.get(id) ?? null,
	);
	const writeFile = spyOn(OPFSAdapter.prototype, "set").mockImplementation(
		async (id, file) => {
			files.set(id, file);
		},
	);
	const removeFile = spyOn(OPFSAdapter.prototype, "remove").mockImplementation(
		async (id) => {
			files.delete(id);
		},
	);

	return {
		storage: new StorageService(),
		readFile,
		writeFile,
		restore() {
			readMetadata.mockRestore();
			writeMetadata.mockRestore();
			readFile.mockRestore();
			writeFile.mockRestore();
			removeFile.mockRestore();
		},
	};
}

function imageAsset(source: MediaAsset["source"]): MediaAsset {
	return {
		id: "image",
		name: "image.png",
		type: "image",
		size: 3,
		lastModified: 1000,
		width: 320,
		height: 240,
		thumbnailUrl: "data:image/png;base64,dGh1bWJuYWls",
		source,
		url: "blob:previous-session",
	};
}

function videoAsset(
	source: MediaAsset["source"],
	gyro?: Record<string, unknown>,
): MediaAsset {
	return {
		id: "video",
		name: "clip.mp4",
		type: "video",
		size: 1000,
		lastModified: 1000,
		width: 1920,
		height: 1080,
		duration: 10,
		fps: 30,
		hasAudio: true,
		rotation: 0,
		thumbnailUrl: "blob:previous-thumb",
		source,
		url: "blob:previous-session",
		...(gyro !== undefined && { gyro }),
	};
}

describe("StorageService media restoration", () => {
	let harness: StorageHarness;

	beforeEach(() => {
		harness = createStorageHarness();
	});

	afterEach(() => {
		harness.restore();
	});

	test.each([
		"native",
		"missing-file",
		"file",
	])("raw rollback preserves %s state without opening the old source", async (kind) => {
		const file = new File(["original bytes"], "old.mp4");
		const original = videoAsset(
			kind === "native"
				? { kind: "native-path", path: "C:/missing.mp4" }
				: { kind: "file", file },
			{ hasImu: true },
		);
		await harness.storage.saveMediaAsset({
			projectId: "project",
			mediaAsset: original,
		});
		if (kind === "missing-file")
			await new OPFSAdapter("unused").remove(original.id);
		const descriptor = Object.getOwnPropertyDescriptor(
			mediaInputSourceAdapter,
			"prepareWorkerSource",
		);
		const prepare = mock(async () => {
			throw new Error("old native source unreadable");
		});
		Object.defineProperty(mediaInputSourceAdapter, "prepareWorkerSource", {
			configurable: true,
			value: prepare,
		});
		const display = spyOn(mediaInputSourceAdapter, "createDisplayUrl");
		try {
			if (kind === "native")
				await expect(
					harness.storage.loadMediaAsset({
						projectId: "project",
						id: original.id,
					}),
				).rejects.toThrow("old native source unreadable");
			prepare.mockClear();
			const state = await harness.storage.captureMediaAssetState({
				projectId: "project",
				id: original.id,
			});
			await harness.storage.saveMediaAsset({
				projectId: "project",
				mediaAsset: {
					...original,
					source: {
						kind: "file",
						file: new File(["replacement"], "new.mp4"),
					},
				},
			});
			await harness.storage.restoreMediaAssetState({
				projectId: "project",
				id: original.id,
				state,
			});
			expect(
				await harness.storage.captureMediaAssetState({
					projectId: "project",
					id: original.id,
				}),
			).toEqual(state);
			expect(state.metadata?.gyro).toEqual({ hasImu: true });
			expect(state.file).toBe(kind === "file" ? file : null);
			expect(prepare).not.toHaveBeenCalled();
			expect(display).not.toHaveBeenCalled();
		} finally {
			if (descriptor)
				Object.defineProperty(
					mediaInputSourceAdapter,
					"prepareWorkerSource",
					descriptor,
				);
			else delete mediaInputSourceAdapter.prepareWorkerSource;
			display.mockRestore();
		}
	});

	test("derived metadata preserves an opened source and skips Worker display URLs", async () => {
		const file = new File([new Uint8Array([1, 2, 3])], "clip.mp4");
		const asset = videoAsset({ kind: "file", file });
		await harness.storage.saveMediaAsset({
			projectId: "project",
			mediaAsset: asset,
		});
		harness.writeFile.mockImplementation(async () => {
			throw new Error("source is already open by the decoder");
		});
		await harness.storage.saveMediaAsset({
			projectId: "project",
			mediaAsset: { ...asset, thumbnailUrl: "data:poster" },
			metadataOnly: true,
		});
		const failingMetadata = spyOn(
			IndexedDBAdapter.prototype,
			"set",
		).mockRejectedValue(new Error("metadata write failed"));
		const createObjectUrl = spyOn(URL, "createObjectURL");
		try {
			await expect(
				harness.storage.saveMediaAsset({
					projectId: "project",
					mediaAsset: { ...asset, thumbnailUrl: "data:rejected" },
					metadataOnly: true,
				}),
			).rejects.toThrow("metadata write failed");
			const restored = await harness.storage.loadMediaAsset({
				projectId: "project",
				id: asset.id,
				forWorker: true,
				includeDisplayUrl: false,
			});
			expect(restored?.thumbnailUrl).toBe("data:poster");
			if (restored?.source.kind !== "file")
				throw new Error("The original source was deleted");
			expect(restored.source.file).toBe(file);
			expect([
				...new Uint8Array(await restored.source.file.arrayBuffer()),
			]).toEqual([1, 2, 3]);
			expect(restored.url).toBeUndefined();
			expect(createObjectUrl).not.toHaveBeenCalled();
		} finally {
			failingMetadata.mockRestore();
			createObjectUrl.mockRestore();
		}
	});
	test.each([
		{ kind: "native-path" as const, path: "C:/media/image.png" },
		{ kind: "app-container-path" as const, path: "/app/media/image.png" },
	])("recreates the display URL for a saved $kind image", async (source) => {
		const asset = imageAsset(source);
		const displayUrl = "http://asset.localhost/restored-image.png";
		const createDisplayUrl = spyOn(
			mediaInputSourceAdapter,
			"createDisplayUrl",
		).mockReturnValue(displayUrl);

		try {
			await harness.storage.saveMediaAsset({
				projectId: "project",
				mediaAsset: asset,
			});
			const restored = await new StorageService().loadMediaAsset({
				projectId: "project",
				id: asset.id,
			});

			expect(restored).toEqual({ ...asset, url: displayUrl });
			expect(createDisplayUrl).toHaveBeenCalledTimes(1);
			expect(createDisplayUrl).toHaveBeenCalledWith(source);
			expect(harness.readFile).not.toHaveBeenCalled();
			expect(harness.writeFile).not.toHaveBeenCalled();
		} finally {
			createDisplayUrl.mockRestore();
		}
	});

	test.each([
		{ kind: "native-path" as const, path: "C:/media/image.png" },
		{ kind: "app-container-path" as const, path: "/app/media/image.png" },
	])("authorizes a saved $kind source before recreating its display URL", async (source) => {
		const asset = imageAsset(source);
		await harness.storage.saveMediaAsset({
			projectId: "project",
			mediaAsset: asset,
		});
		const originalPrepareWorkerSource = Object.getOwnPropertyDescriptor(
			mediaInputSourceAdapter,
			"prepareWorkerSource",
		);
		const prepareGate = Promise.withResolvers<void>();
		const preparationStarted = Promise.withResolvers<void>();
		const displayUrlCalled = Promise.withResolvers<void>();
		const prepareWorkerSource = mock(async (path: string) => {
			preparationStarted.resolve();
			await prepareGate.promise;
			return path;
		});
		Object.defineProperty(mediaInputSourceAdapter, "prepareWorkerSource", {
			configurable: true,
			value: prepareWorkerSource,
		});
		const createDisplayUrl = spyOn(
			mediaInputSourceAdapter,
			"createDisplayUrl",
		).mockImplementation((displaySource) => {
			displayUrlCalled.resolve();
			return `display:${displaySource.kind}`;
		});

		try {
			const loading = new StorageService().loadMediaAsset({
				projectId: "project",
				id: asset.id,
			});
			const firstBoundary = await Promise.race([
				preparationStarted.promise.then(() => "prepare"),
				displayUrlCalled.promise.then(() => "display"),
			]);

			expect(firstBoundary).toBe("prepare");
			expect(prepareWorkerSource).toHaveBeenCalledTimes(1);
			expect(prepareWorkerSource).toHaveBeenCalledWith(source.path);
			expect(createDisplayUrl).not.toHaveBeenCalled();
			prepareGate.resolve();
			await expect(loading).resolves.toEqual({
				...asset,
				url: `display:${source.kind}`,
			});
		} finally {
			prepareGate.resolve();
			createDisplayUrl.mockRestore();
			if (originalPrepareWorkerSource) {
				Object.defineProperty(
					mediaInputSourceAdapter,
					"prepareWorkerSource",
					originalPrepareWorkerSource,
				);
			} else {
				delete mediaInputSourceAdapter.prepareWorkerSource;
			}
		}
	});

	test.each([
		{
			name: "image.png",
			contents: "png",
			type: "image/png",
			displayType: "image/png",
		},
		{
			name: "image.svg",
			contents: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
			type: "",
			displayType: "image/svg+xml",
		},
	])("restores OPFS $name display behavior", async (fixture) => {
		const file = new File([fixture.contents], fixture.name, {
			type: fixture.type,
			lastModified: 1000,
		});
		const asset = imageAsset({ kind: "file", file });
		await harness.storage.saveMediaAsset({
			projectId: "project",
			mediaAsset: asset,
		});
		let createdBlob: Blob | undefined;
		const createObjectUrl = spyOn(URL, "createObjectURL").mockImplementation(
			(blob) => {
				if (!(blob instanceof Blob)) throw new Error("Expected image Blob");
				createdBlob = blob;
				return "blob:owned";
			},
		);

		try {
			const restored = await new StorageService().loadMediaAsset({
				projectId: "project",
				id: asset.id,
			});

			expect(restored).toMatchObject({
				type: "image",
				source: { kind: "file", file },
				thumbnailUrl: asset.thumbnailUrl,
				size: file.size,
			});
			expect(restored?.source).toEqual({ kind: "file", file });
			expect(harness.writeFile).toHaveBeenCalledTimes(1);
			expect(harness.writeFile).toHaveBeenCalledWith(asset.id, file);
			expect(harness.readFile).toHaveBeenCalledTimes(1);
			expect(harness.readFile).toHaveBeenCalledWith(asset.id);
			expect(restored?.url).toBe("blob:owned");
			expect(createdBlob).toBeInstanceOf(Blob);
			if (!createdBlob) throw new Error("No blob passed to createObjectURL");
			expect(createdBlob.type).toBe(fixture.displayType);
			expect(await createdBlob.text()).toBe(fixture.contents);
		} finally {
			createObjectUrl.mockRestore();
		}
	});

	test.each([
		{ kind: "native-path" as const, path: "C:/media/image.png" },
		{ kind: "app-container-path" as const, path: "/app/media/image.png" },
		{
			kind: "content-uri" as const,
			uri: "content://media/images/42",
			capabilityId: "content://media/images/42",
			grantDisposition: "persisted" as const,
		},
	])("rejects saved $kind sources unsupported by the web host", async (source) => {
		const asset = imageAsset(source);
		await harness.storage.saveMediaAsset({
			projectId: "project",
			mediaAsset: asset,
		});

		await expect(
			new StorageService().loadMediaAsset({
				projectId: "project",
				id: asset.id,
			}),
		).rejects.toThrow(
			`Media source "${source.kind}" is not readable in a web build`,
		);
	});

	test.each([
		{
			label: "backfills both flags",
			gyro: { hasImu: true, imuDataRef: "sensor-ref" },
			cache: "ready",
			expected: {
				hasImu: true,
				imuDataRef: "sensor-ref",
				hasCurrentOrientations: true,
				hasStabilizationTargets: true,
			},
			reads: true,
		},
		{
			label: "preserves explicit false and unrelated metadata",
			gyro: { hasImu: true, hasCurrentOrientations: false, sampleRate: 400 },
			cache: "ready",
			expected: {
				hasImu: true,
				hasCurrentOrientations: false,
				hasStabilizationTargets: true,
				sampleRate: 400,
			},
			reads: true,
		},
		{
			label: "skips complete metadata",
			gyro: { hasCurrentOrientations: true, hasStabilizationTargets: false },
			cache: "ready",
			expected: {
				hasCurrentOrientations: true,
				hasStabilizationTargets: false,
			},
			reads: false,
		},
		{
			label: "skips assets without gyro metadata",
			gyro: undefined,
			cache: "ready",
			expected: undefined,
			reads: false,
		},
		{
			label: "keeps missing facts when cache is absent",
			gyro: { hasImu: true },
			cache: "missing",
			expected: { hasImu: true },
			reads: true,
		},
		{
			label: "opens the asset when telemetry lookup fails",
			gyro: { hasImu: true },
			cache: "error",
			expected: { hasImu: true },
			reads: true,
		},
	])("restores telemetry availability: $label", async ({
		gyro,
		cache,
		expected,
		reads,
	}) => {
		const createDisplayUrl = spyOn(
			mediaInputSourceAdapter,
			"createDisplayUrl",
		).mockReturnValue("asset://clip.mp4");
		const lookup = spyOn(
			mediaTelemetry,
			"loadTelemetryMeta",
		).mockImplementation(async () => {
			if (cache === "error") throw new Error("Telemetry cache unavailable");
			if (cache === "missing") return undefined;
			return {
				assetId: "sensor-ref",
				hasImu: true,
				hasGps: false,
				hasExposure: false,
				hasQuaternions: false,
				hasCurrentOrientations: true,
				hasStabilizationTargets: true,
				hasLens: false,
			};
		});
		try {
			const asset = videoAsset(
				{ kind: "native-path", path: "C:/media/clip.mp4" },
				gyro,
			);
			await harness.storage.saveMediaAsset({
				projectId: "project",
				mediaAsset: asset,
			});
			const restored = await harness.storage.loadMediaAsset({
				projectId: "project",
				id: asset.id,
			});
			expect(restored?.gyro).toEqual(expected);
			expect(restored?.url).toBe("asset://clip.mp4");
			expect(lookup).toHaveBeenCalledTimes(reads ? 1 : 0);
			if (reads)
				expect(lookup).toHaveBeenCalledWith(gyro?.imuDataRef ?? asset.id);
		} finally {
			createDisplayUrl.mockRestore();
			lookup.mockRestore();
		}
	});
});
