import { expect, spyOn, test } from "bun:test";
import { shouldLoadProjects, useProjectsData } from "./projects-data";
import { storageService } from "@/services/storage/service";
import fixture from "../../../../../packages/api/__tests__/fixtures/project-transaction-matrix.json";

test("loads project data on initial mount while the document is hidden", () => {
	expect(
		shouldLoadProjects({
			isInitialized: false,
			visibilityState: "hidden",
		}),
	).toBe(true);
});

test("does not reload initialized project data while the document is hidden", () => {
	expect(
		shouldLoadProjects({
			isInitialized: true,
			visibilityState: "hidden",
		}),
	).toBe(false);
});

test("reloads project data when the document is visible", () => {
	expect(
		shouldLoadProjects({
			isInitialized: true,
			visibilityState: "visible",
		}),
	).toBe(true);
});

test("imports independent projects and publishes metadata only after persistence", async () => {
	const initialProjects = useProjectsData.getState().projects;
	const source = structuredClone(fixture.seed);
	const text = JSON.stringify({ bundleVersion: 1, document: source });
	const save = spyOn(storageService, "saveProject").mockImplementation(
		async () => {
			// An in-flight write must not appear in the list yet.
			expect(useProjectsData.getState().projects).toHaveLength(
				save.mock.calls.length - 1,
			);
		},
	);
	const loadMedia = spyOn(storageService, "loadAllMediaAssets");
	const saveMedia = spyOn(storageService, "saveMediaAsset");
	useProjectsData.setState({ projects: [] });
	try {
		const firstImport = await useProjectsData
			.getState()
			.importProjectFile({ text });
		const secondImport = await useProjectsData
			.getState()
			.importProjectFile({ text });
		const { id: firstId, hasLocators } = firstImport;
		const secondId = secondImport.id;
		expect(firstId).not.toBe(source.projectId);
		expect(secondId).not.toBe(firstId);
		expect(hasLocators).toBe(false);
		expect(
			useProjectsData.getState().projects.map((project) => project.id),
		).toEqual([secondId, firstId]);
		const saved = save.mock.calls[0][0].project;
		expect(saved.metadata.id).toBe(firstId);
		expect(saved.headlessDocumentBundle?.document.projectId).toBe(firstId);
		expect(saved.headlessDocumentBundle?.document.scenes).toEqual(
			source.scenes,
		);
		expect(saved.headlessDocumentBundle?.document.media).toEqual(source.media);
		expect(saved.headlessDocumentBundle?.document.providers).toEqual(
			source.providers,
		);
		expect(source.projectId).toBe(fixture.seed.projectId);
		expect(loadMedia).not.toHaveBeenCalled();
		expect(saveMedia).not.toHaveBeenCalled();
	} finally {
		save.mockRestore();
		loadMedia.mockRestore();
		saveMedia.mockRestore();
		useProjectsData.setState({ projects: initialProjects });
	}
});

test("reports source locator presence on imported projects", async () => {
	const initialProjects = useProjectsData.getState().projects;
	const source = {
		...structuredClone(fixture.seed),
		media: fixture.seed.media.map((media) => ({
			...media,
			source: {
				version: 1,
				kind: "native-path",
				locator: "/offline/import-test.mp4",
			},
		})),
	};
	const text = JSON.stringify({ bundleVersion: 1, document: source });
	const save = spyOn(storageService, "saveProject").mockResolvedValue();
	try {
		const imported = await useProjectsData
			.getState()
			.importProjectFile({ text });
		expect(imported.hasLocators).toBe(true);
	} finally {
		save.mockRestore();
		useProjectsData.setState({ projects: initialProjects });
	}
});

test("invalid imports never persist or change the project list", async () => {
	const projects = useProjectsData.getState().projects;
	const save = spyOn(storageService, "saveProject").mockResolvedValue();
	try {
		await expect(
			useProjectsData.getState().importProjectFile({ text: "invalid" }),
		).rejects.toThrow();
		expect(save).not.toHaveBeenCalled();
		expect(useProjectsData.getState().projects).toBe(projects);
	} finally {
		save.mockRestore();
	}
});

test("failed import persistence leaves the project list unchanged", async () => {
	const projects = useProjectsData.getState().projects;
	const save = spyOn(storageService, "saveProject").mockRejectedValue(
		new Error("Storage full"),
	);
	try {
		await expect(
			useProjectsData.getState().importProjectFile({
				text: JSON.stringify({ bundleVersion: 1, document: fixture.seed }),
			}),
		).rejects.toThrow("Storage full");
		expect(useProjectsData.getState().projects).toBe(projects);
	} finally {
		save.mockRestore();
	}
});
