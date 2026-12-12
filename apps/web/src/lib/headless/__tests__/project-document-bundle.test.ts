import { expect, test } from "bun:test";
import fixture from "../../../../../../packages/api/__tests__/fixtures/project-transaction-matrix.json";
import type { ProjectDocument } from "@rimecut/api/headless";
import type { TProject } from "@/lib/project/types";
import { ZERO_MEDIA_TIME } from "@/lib/wasm/media-time";
import { getCurrentPlatform } from "@/lib/plugins/platform";
import { buildDefaultScene } from "@/lib/scenes";
import {
	forkStoredProjectDocument,
	renameStoredProjectDocument,
} from "../project-document-bundle";
import { projectToHeadlessDocument } from "../project-document-adapter";

function storedProject(): TProject {
	const document = structuredClone(fixture.seed) as ProjectDocument;
	return {
		metadata: {
			id: document.projectId,
			name: document.metadata.title,
			createdAt: new Date(0),
			updatedAt: new Date(0),
			duration: ZERO_MEDIA_TIME,
		},
		scenes: [],
		currentSceneId: "A",
		version: 1,
		projectSchemaVersion: 2,
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 640, height: 320 },
			background: { type: "color", color: "#123456" },
		},
		headlessDocumentBundle: { bundleVersion: 1, document },
	};
}

test("stored title rename uses native transaction and survives canonical reopen with every unknown envelope", async () => {
	const source = storedProject();
	const before = structuredClone(source.headlessDocumentBundle!.document);
	const renamed = await renameStoredProjectDocument(
		source,
		"Renamed on Projects",
		300,
	);
	const document = renamed.headlessDocumentBundle!.document;
	expect(document.metadata.title).toBe("Renamed on Projects");
	expect(renamed.metadata.name).toBe(document.metadata.title);
	expect(renamed.metadata.updatedAt.getTime()).toBe(300);
	expect(document).toEqual({
		...before,
		revision: document.revision,
		metadata: {
			...before.metadata,
			title: "Renamed on Projects",
			updatedAtMs: 300,
		},
	});
	expect(document.revision.counter).toBe(before.revision.counter + 1);
	expect(
		await projectToHeadlessDocument(renamed, getCurrentPlatform()),
	).toEqual(document);
	expect(source.headlessDocumentBundle!.document).toEqual(before);
});

test("native fork assigns new identity and preserves canonical scenes, media, providers, settings and unknown envelopes", async () => {
	const source = storedProject();
	const before = structuredClone(source.headlessDocumentBundle!.document);
	const forked = await forkStoredProjectDocument(source, {
		projectId: "fork-new-project",
		title: "Duplicate",
		createdAtMs: 400,
		updatedAtMs: 400,
	});
	const document = forked.headlessDocumentBundle!.document;
	expect(forked.metadata.id).toBe("fork-new-project");
	expect(forked.metadata.name).toBe("Duplicate");
	expect(document.revision.counter).toBe(0);
	expect(document.revision.hash).toMatch(/^[0-9a-f]{64}$/);
	expect(document.revision.hash).not.toBe(before.revision.hash);
	expect(document).toEqual({
		...before,
		projectId: "fork-new-project",
		revision: document.revision,
		metadata: {
			...before.metadata,
			title: "Duplicate",
			createdAtMs: 400,
			updatedAtMs: 400,
			host: document.metadata.host,
		},
	});
	expect(await projectToHeadlessDocument(forked, getCurrentPlatform())).toEqual(
		document,
	);
	expect(source.headlessDocumentBundle!.document).toEqual(before);
	await expect(
		forkStoredProjectDocument(source, {
			projectId: before.projectId,
			title: "Invalid",
			createdAtMs: 400,
			updatedAtMs: 400,
		}),
	).rejects.toThrow(/different non-empty/);
});

test("legacy hydrated scene Dates enter the Session as JSON and accept a native transaction", async () => {
	const scene = buildDefaultScene({ name: "Legacy main", isMain: true });
	scene.createdAt = new Date("2024-01-02T03:04:05.000Z");
	scene.updatedAt = new Date("2024-02-03T04:05:06.000Z");
	const legacy: TProject = {
		...storedProject(),
		headlessDocumentBundle: undefined,
		scenes: [scene],
		currentSceneId: scene.id,
	};
	const document = await projectToHeadlessDocument(
		legacy,
		getCurrentPlatform(),
	);
	expect(document.scenes[0]?.payload).toEqual(
		JSON.parse(JSON.stringify(scene)),
	);
	const renamed = await renameStoredProjectDocument(
		legacy,
		"Legacy renamed",
		300,
	);
	expect(renamed.headlessDocumentBundle?.document.metadata.title).toBe(
		"Legacy renamed",
	);
	expect(renamed.headlessDocumentBundle?.document.scenes).toEqual(
		document.scenes,
	);
	expect(scene.createdAt).toBeInstanceOf(Date);
});
