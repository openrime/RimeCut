import { expect, spyOn, test } from "bun:test";
import {
	createInMemoryEngine,
	type ProjectDocument,
	type ProjectTransactionOutcome,
} from "@rimecut/api/headless/host";
import {
	executeProjectTransactionJson,
	reapplyProjectDocumentDeltaJson,
} from "rimecut-wasm";
import type { TProject } from "@/lib/project/types";
import { projectToHeadlessDocument } from "@/lib/headless/project-document-adapter";
import type { TScene } from "@/lib/timeline/types";
import type { MediaTime } from "@/lib/wasm";
import { StorageService } from "../service";
import { IndexedDBAdapter } from "../indexeddb-adapter";
import matrix from "../../../../../../packages/api/__tests__/fixtures/document-preservation-matrix.json";

test.each([
	"direct",
	"nn-features",
	"opflow",
])("actual host serialization of %s retains a versioned canonical checkpoint and reopening preserves all unknown envelopes", async (mode) => {
	const document = structuredClone(matrix.seed) as ProjectDocument;
	const reference = document.scenes[0];
	const scene = (reference.payload.scenePayload ?? reference.payload) as TScene;
	const stitchSettings = {
		"panorama.stitchMode": mode,
		"panorama.colorCorrection.enabled": true,
		"panorama.colorCorrection.method": "disflow",
		"panorama.opflow.colorCorrection.enabled": true,
		"panorama.opflow.colorCorrection.method": "existing",
		"panorama.nn-features.softAlphaMask.enabled": true,
	};
	Object.assign(scene.tracks.main.elements[0].params, stitchSettings);
	let stored: unknown;
	const all = spyOn(IndexedDBAdapter.prototype, "getAll").mockResolvedValue([]);
	const get = spyOn(IndexedDBAdapter.prototype, "get").mockImplementation(
		async () => structuredClone(stored),
	);
	const write = spyOn(IndexedDBAdapter.prototype, "set").mockImplementation(
		async (_id, value) => {
			stored = structuredClone(value);
		},
	);
	const project: TProject = {
		version: 1,
		metadata: {
			id: document.projectId,
			name: document.metadata.title,
			createdAt: new Date(0),
			updatedAt: new Date(0),
			duration: 240000 as MediaTime,
		},
		scenes: [],
		currentSceneId: document.currentSceneId ?? "",
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 640, height: 320 },
			background: { type: "color", color: "#000000" },
		},
		headlessDocumentBundle: { bundleVersion: 1, document },
	};
	try {
		await new StorageService().saveProject({ project });
		if (
			!stored ||
			typeof stored !== "object" ||
			!("headlessDocumentBundle" in stored)
		)
			throw new Error("host store dropped canonical checkpoint");
		expect(stored.headlessDocumentBundle).toEqual(
			project.headlessDocumentBundle,
		);
		const saved = stored.headlessDocumentBundle;
		if (
			!saved ||
			typeof saved !== "object" ||
			!("bundleVersion" in saved) ||
			saved.bundleVersion !== 1 ||
			!("document" in saved)
		)
			throw new Error("invalid stored checkpoint");
		const restored = await new StorageService().loadProject({
			id: document.projectId,
		});
		if (!restored) throw new Error("could not reopen saved project");
		const reopened = await projectToHeadlessDocument(restored.project, "web");
		expect(reopened).toEqual(document);
		const reopenedReference = reopened.scenes[0];
		const reopenedScene = (reopenedReference.payload.scenePayload ??
			reopenedReference.payload) as TScene;
		expect(reopenedScene.tracks.main.elements[0].params).toMatchObject(
			stitchSettings,
		);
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
		}).openSession({ document: reopened });
		try {
			expect(await session.snapshot()).toEqual(document);
			expect((await session.undoEdit()).status).toBe("failed");
		} finally {
			await session.dispose();
		}
	} finally {
		all.mockRestore();
		get.mockRestore();
		write.mockRestore();
	}
});

test("unsupported or cross-project canonical checkpoints reject instead of rebuilding a partial UI document", async () => {
	const document = structuredClone(matrix.seed) as ProjectDocument;
	const project: TProject = {
		version: 1,
		metadata: {
			id: "different-project",
			name: "Different",
			createdAt: new Date(0),
			updatedAt: new Date(0),
			duration: 0 as MediaTime,
		},
		scenes: [],
		currentSceneId: "",
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 640, height: 320 },
			background: { type: "color", color: "#000000" },
		},
		headlessDocumentBundle: { bundleVersion: 1, document },
	};
	await expect(projectToHeadlessDocument(project, "web")).rejects.toThrow(
		"Invalid canonical project document bundle",
	);
});

test("opens a local correction camera and leaves its stored checkpoint intact until save", async () => {
	const document = structuredClone(matrix.seed) as ProjectDocument;
	const reference = document.scenes[0];
	const scene = (reference.payload.scenePayload ?? reference.payload) as TScene;
	const { main } = scene.tracks;
	const original = main.elements[0];
	const legacy = {
		...original,
		params: {
			...original.params,
			"panorama.fov": 120,
			"panorama.correction": 0,
		},
	};
	const stored = {
		metadata: {
			id: document.projectId,
			name: document.metadata.title,
			createdAt: new Date(0).toISOString(),
			updatedAt: new Date(0).toISOString(),
			duration: 240000,
		},
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 640, height: 320 },
			background: { type: "color", color: "#000000" },
		},
		currentSceneId: reference.sceneId,
		version: 32,
		scenes: [
			{
				...scene,
				tracks: { ...scene.tracks, main: { ...main, elements: [legacy] } },
			},
		],
	};
	const all = spyOn(IndexedDBAdapter.prototype, "getAll").mockResolvedValue([]);
	const get = spyOn(IndexedDBAdapter.prototype, "get").mockImplementation(
		async () => structuredClone(stored),
	);
	const write = spyOn(IndexedDBAdapter.prototype, "set").mockResolvedValue();
	try {
		const storage = new StorageService();
		const restored = await storage.loadProject({ id: document.projectId });
		const camera = restored?.project.scenes[0].tracks.main.elements[0].params;
		expect(camera?.["panorama.fov"]).toBe(120);
		expect(camera?.["panorama.distortion"]).toBe(1);
		expect(camera?.["panorama.correction"]).toBeUndefined();
		expect(
			stored.scenes[0].tracks.main.elements[0].params["panorama.correction"],
		).toBe(0);
		expect(write).not.toHaveBeenCalled();
	} finally {
		all.mockRestore();
		get.mockRestore();
		write.mockRestore();
	}
});
