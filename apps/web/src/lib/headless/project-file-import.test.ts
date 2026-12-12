import { expect, test } from "bun:test";
import fixture from "../../../../../packages/api/__tests__/fixtures/project-transaction-matrix.json";
import { importProjectFile } from "./project-file-import";

test("imports supported scenes while preserving opaque owners", () => {
	const source = structuredClone(fixture.seed);
	const opaque = {
		sceneId: "opaque",
		ownerFeatureId: "acme.other",
		payloadSchemaVersion: 1,
		payloadHash: "0".repeat(64),
		payload: { opaque: 42 },
	};
	const project = importProjectFile(
		JSON.stringify({
			bundleVersion: 1,
			document: {
				...source,
				currentSceneId: "opaque",
				scenes: [...source.scenes, opaque],
			},
		}),
		"imported-opaque",
		100,
	);
	expect(project.scenes.map((scene) => scene.id)).not.toContain("opaque");
	expect(project.currentSceneId).toBe(project.scenes[0].id);
	expect(project.headlessDocumentBundle?.document.scenes.at(-1)).toEqual(
		opaque,
	);
	expect(project.headlessDocumentBundle?.document.currentSceneId).toBe(
		"opaque",
	);
});

test("imports a new identity while retaining canonical scenes, media and provider config", () => {
	const source = structuredClone(fixture.seed);
	const text = JSON.stringify({ bundleVersion: 1, document: source });
	const project = importProjectFile(text, "imported-project", 100);
	expect(project.metadata.id).toBe("imported-project");
	expect(project.headlessDocumentBundle?.document.scenes).toEqual(
		source.scenes,
	);
	expect(project.headlessDocumentBundle?.document.media).toEqual(source.media);
	expect(project.headlessDocumentBundle?.document.providers).toEqual(
		source.providers,
	);
	expect(project.headlessDocumentBundle?.document.revision.counter).toBe(0);
	expect(project.scenes.length).toBeGreaterThan(0);
	expect(project.scenes[0].createdAt).toBeInstanceOf(Date);
	expect(JSON.parse(text).document.projectId).toBe(source.projectId);
});

test("migrates a portable correction camera before the imported document is stored", () => {
	const source = structuredClone(fixture.seed);
	const ref = source.scenes[0];
	const scene = ref.payload.scenePayload ?? ref.payload;
	if (!("tracks" in scene))
		throw new Error("Fixture is missing its editable scene");
	const original = scene.tracks.main.elements[0];
	const legacyClip = {
		...original,
		params: {
			...original.params,
			"panorama.mode": "little-planet",
			"panorama.fov": 120,
			"panorama.correction": 0,
		},
	};
	const document = {
		...source,
		scenes: [
			{
				...ref,
				payload: {
					...ref.payload,
					scenePayload: {
						...scene,
						tracks: {
							...scene.tracks,
							main: { ...scene.tracks.main, elements: [legacyClip] },
						},
					},
				},
			},
			...source.scenes.slice(1),
		],
	};
	const text = JSON.stringify({ bundleVersion: 1, document });
	const imported = importProjectFile(text, "migration-import", 100);
	const params = imported.scenes[0].tracks.main.elements[0].params;
	expect(params["panorama.fov"]).toBe(120);
	expect(params["panorama.distortion"]).toBe(1);
	expect(params["panorama.correction"]).toBeUndefined();
	expect(
		imported.headlessDocumentBundle?.document.scenes[0].payloadHash,
	).not.toBe(ref.payloadHash);
	expect(
		JSON.stringify(imported.headlessDocumentBundle?.document),
	).not.toContain("panorama.correction");
	expect(
		JSON.parse(text).document.scenes[0].payload.scenePayload.tracks.main
			.elements[0].params["panorama.correction"],
	).toBe(0);
});
