import * as projectFileIO from "@/services/storage/project-file-io";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import { expect, spyOn, test } from "bun:test";
import type { ProjectDocument } from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import fixture from "../../../../../packages/api/__tests__/fixtures/project-transaction-matrix.json";
import { storageService } from "@/services/storage/service";
import { IndexedDBAdapter } from "@/services/storage/indexeddb-adapter";
import { OPFSAdapter } from "@/services/storage/opfs-adapter";
import { captureProjectFile } from "./project-file";
import { importProjectFile } from "./project-file-import";
import { recoverImportedMedia } from "./media-recovery";

// Use real storage service serialization with isolated in-memory host persistence.
// Adapter instances stay separate, so the imported project cannot accidentally
// render from the original project's storage namespace.
test("real video file survives export, import and asset reload; missing media stays offline", async () => {
	const metadata = new Map<string, unknown>();
	const files = new Map<string, File>();
	const key = (adapter: object, id: string) =>
		`${JSON.stringify(adapter)}:${id}`;
	const spies = [
		spyOn(IndexedDBAdapter.prototype, "get").mockImplementation(async function (
			this: object,
			id,
		) {
			return structuredClone(metadata.get(key(this, id)) ?? null);
		}),
		spyOn(IndexedDBAdapter.prototype, "set").mockImplementation(async function (
			this: object,
			id,
			value,
		) {
			metadata.set(key(this, id), structuredClone(value));
		}),
		spyOn(OPFSAdapter.prototype, "get").mockImplementation(async function (
			this: object,
			id,
		) {
			return files.get(key(this, id)) ?? null;
		}),
		spyOn(OPFSAdapter.prototype, "set").mockImplementation(async function (
			this: object,
			id,
			value,
		) {
			files.set(key(this, id), value);
		}),
	];
	const input = Bun.file("tests/ui_automation/fixtures/test-video.mp4");
	const file = new File([await input.arrayBuffer()], "test-video.mp4", {
		type: "video/mp4",
		lastModified: 1000,
	});
	const asset = {
		id: "clip",
		name: file.name,
		size: file.size,
		lastModified: 1000,
		type: "video" as const,
		source: { kind: "file" as const, file },
	};
	const source = structuredClone(fixture.seed) as ProjectDocument;
	const { source: _runtimeSource, ...portable } = asset;
	const documentWithMedia: ProjectDocument = {
		...source,
		media: [
			{
				mediaId: "clip",
				descriptorVersion: 1,
				metadata: portable,
				source: {
					version: 1,
					kind: "pool",
					locator: `${source.projectId}/clip`,
				},
			},
		],
	};
	const session = await createInMemoryEngine().openSession({
		document: documentWithMedia,
	});
	try {
		await storageService.saveMediaAsset({
			projectId: source.projectId,
			mediaAsset: asset,
		});
		const text = await captureProjectFile(session, source.projectId, true, [
			asset,
		]);
		expect(text).not.toContain("base64");
		const imported = importProjectFile(text, "reloaded");
		const document = imported.headlessDocumentBundle?.document;
		if (!document) throw new Error("Missing imported document");
		const before = structuredClone(document);
		const result = await recoverImportedMedia({
			document,
			projectId: "reloaded",
		});
		expect(result).toEqual([{ mediaId: "clip", restored: true }]);
		const restored = await storageService.loadMediaAsset({
			projectId: "reloaded",
			id: "clip",
			includeDisplayUrl: false,
		});
		expect(restored?.id).toBe("clip");
		if (restored?.source.kind !== "file")
			throw new Error("Missing file source");
		expect(await restored.source.file.arrayBuffer()).toEqual(
			await file.arrayBuffer(),
		);
		expect(document).toEqual(before);
		files.clear();
		expect(
			await recoverImportedMedia({ document, projectId: "offline" }),
		).toEqual([
			{
				mediaId: "clip",
				restored: false,
				reason: "pool identity or bytes missing",
			},
		]);
		expect(
			await storageService.loadMediaAsset({ projectId: "offline", id: "clip" }),
		).toBeNull();
	} finally {
		await session.dispose();
		for (const spy of spies) spy.mockRestore();
	}
});

test("external locators require explicit host intent, and unreadable sources stay offline independently", async () => {
	const source = structuredClone(fixture.seed) as ProjectDocument;
	const metadata = {
		name: "clip.mp4",
		type: "video",
		size: 12,
		lastModified: 1,
	};
	const document: ProjectDocument = {
		...source,
		media: ["readable", "unreadable", "declined"].map((mediaId) => ({
			mediaId,
			descriptorVersion: 1,
			metadata,
			source: {
				version: 1,
				kind: "native-path",
				locator: `C:/media/${mediaId}.mp4`,
			},
		})),
	};
	const authorize = spyOn(
		projectFileIO,
		"authorizeProjectMediaLocator",
	).mockResolvedValue(true);
	const size = spyOn(mediaInputSourceAdapter, "getSize").mockResolvedValue(12);
	const read = spyOn(mediaInputSourceAdapter, "readRange").mockImplementation(
		async (source) => {
			if (source.kind !== "native-path" || source.path.includes("unreadable"))
				throw new Error("permission denied");
			return new Uint8Array(12);
		},
	);
	const save = spyOn(storageService, "saveMediaAsset").mockResolvedValue();
	try {
		const results = await recoverImportedMedia({
			document,
			projectId: "target",
		});
		expect(results.map((result) => result.restored)).toEqual([
			true,
			false,
			true,
		]);
		expect(results[1].reason).toBe("permission denied");
		expect(authorize).toHaveBeenCalledTimes(1);
		expect(size).toHaveBeenCalledTimes(3);
		expect(save).toHaveBeenCalledTimes(2);
		expect(save.mock.calls[0][0].mediaAsset.id).toBe("readable");
		authorize.mockClear();
		authorize.mockResolvedValue(false);
		size.mockClear();
		read.mockClear();
		save.mockClear();
		const declined = await recoverImportedMedia({
			document,
			projectId: "declined-target",
		});
		expect(authorize).toHaveBeenCalledTimes(1);
		expect(declined.every((result) => !result.restored)).toBe(true);
		expect(size).not.toHaveBeenCalled();
		expect(read).not.toHaveBeenCalled();
		expect(save).not.toHaveBeenCalled();
	} finally {
		authorize.mockRestore();
		size.mockRestore();
		read.mockRestore();
		save.mockRestore();
	}
});

test("recording:// and content:// locators do not block filesystem authorization for local clips", async () => {
	const source = structuredClone(fixture.seed) as ProjectDocument;
	const metadata = {
		name: "clip.mp4",
		type: "video",
		size: 12,
		lastModified: 1,
	};
	const document: ProjectDocument = {
		...source,
		media: [
			{
				mediaId: "local-clip",
				descriptorVersion: 1,
				metadata,
				source: {
					version: 1,
					kind: "native-path",
					locator: "C:/media/local-clip.mp4",
				},
			},
			{
				mediaId: "recording-clip",
				descriptorVersion: 1,
				metadata,
				source: {
					version: 1,
					kind: "app-container-path",
					locator: "recording://session-1/take-1",
				},
			},
			{
				mediaId: "android-clip",
				descriptorVersion: 1,
				metadata,
				source: {
					version: 1,
					kind: "content-uri",
					locator: "content://media/external/video/42",
				},
			},
		],
	};
	const authorize = spyOn(
		projectFileIO,
		"authorizeProjectMediaLocator",
	).mockResolvedValue(true);
	const size = spyOn(mediaInputSourceAdapter, "getSize").mockResolvedValue(12);
	const read = spyOn(mediaInputSourceAdapter, "readRange").mockResolvedValue(
		new Uint8Array(12),
	);
	const save = spyOn(storageService, "saveMediaAsset").mockResolvedValue();
	try {
		const results = await recoverImportedMedia({
			document,
			projectId: "mixed-target",
		});
		expect(authorize).toHaveBeenCalledTimes(1);
		expect(authorize).toHaveBeenCalledWith(["C:/media/local-clip.mp4"]);
		expect(results.every((result) => result.restored)).toBe(true);
	} finally {
		authorize.mockRestore();
		size.mockRestore();
		read.mockRestore();
		save.mockRestore();
	}
});
