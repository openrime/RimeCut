import { expect, spyOn, test } from "bun:test";
import * as projectFileIO from "@/services/storage/project-file-io";
import { parseProjectFile } from "@/lib/headless/project-file";
import { ProjectManager, isCurrentProjectSave } from "../project-manager";
import type { EditorCore } from "@/core";
import type { TProject } from "@/lib/project/types";
import type { HeadlessProjectAdapter } from "../headless-project-adapter";
import type {
	HeadlessSession,
	ProjectCommandResult,
} from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import { createHeadlessProjectAdapter } from "../headless-project-adapter";
import {
	parseTimelineEditCommand,
	trimScenePayload,
} from "@rimecut/api/headless/host";
import {
	executeProjectTransactionJson,
	reapplyProjectDocumentDeltaJson,
} from "rimecut-wasm";
import type {
	ProjectCommand,
	ProjectRenderSettings,
	ProjectTransactionOutcome,
} from "@rimecut/api/headless/host";
import { CommandManager } from "../commands";
import { SelectionManager } from "../selection-manager";
import { ScenesManager } from "../scenes-manager";

const baseProject = {
	metadata: {
		id: "prj",
		name: "prj",
		updatedAt: new Date(),
		createdAt: new Date(),
		version: 1,
		thumbnail: null,
	},
	settings: {
		fps: { numerator: 30, denominator: 1 },
		canvasSize: { width: 1920, height: 1080 },
		background: { type: "color", color: "#000000" },
	},
	scenes: [],
	activeSceneId: null,
	timelineViewState: {},
	agentHistory: null,
	providers: {},
	providerConfig: {},
	version: 1,
	projectSchemaVersion: 2,
} as unknown as TProject;

const appliedResult: ProjectCommandResult = {
	status: "applied",
	commandId: "cmd",
	nextRevision: { counter: 1, hash: "0".repeat(64) },
	patch: { ops: [] },
	document: {
		projectId: "prj",
		schemaVersion: 2,
		revision: { counter: 1, hash: "0".repeat(64) },
		metadata: {
			title: "prj",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "web", appVersion: "0.4.0" },
		},
		providers: {},
		timeline: {
			durationMicroseconds: 1,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48000,
			channels: 2,
		},
		scenes: [],
	},
};

test("project export passes the locator choice from the manager to the saved file", async () => {
	const document = {
		...appliedResult.document,
		media: [
			{
				mediaId: "clip",
				descriptorVersion: 1,
				metadata: {},
				source: {
					version: 1 as const,
					kind: "native-path" as const,
					locator: "C:/private/clip.mp4",
				},
			},
		],
	};
	const session = await createInMemoryEngine().openSession({ document });
	const editor = {
		getHeadlessSession: () => session,
		media: { getAssets: () => [] },
	} as unknown as EditorCore;
	const manager = new ProjectManager(editor);
	manager.setActiveProject({ project: baseProject });
	const outputs: string[] = [];
	const picker = spyOn(
		projectFileIO,
		"pickProjectFileDestination",
	).mockResolvedValue({
		write: async (text) => {
			outputs.push(text);
		},
	});
	try {
		await manager.exportProjectFile(false);
		await manager.exportProjectFile(true);
		expect(parseProjectFile(outputs[0]).media?.[0].source).toBeUndefined();
		expect(parseProjectFile(outputs[1]).media?.[0].source?.locator).toBe(
			"C:/private/clip.mp4",
		);
	} finally {
		picker.mockRestore();
		await session.dispose();
	}
});

test("provider selection updates dispatch through the attached headless session", async () => {
	const editor = {
		save: { markDirty: () => undefined },
	} as unknown as EditorCore;
	const manager = new ProjectManager(editor);
	manager.setActiveProject({ project: baseProject });
	const calls: string[] = [];
	const adapter: HeadlessProjectAdapter = {
		historyOwner: Symbol("test-history"),
		executeProjectTransaction: async () => {
			throw new Error(
				"Project transactions are not used by this provider unit seam",
			);
		},
		getHistoryState: () => undefined,
		setProvider: async (capability) => {
			calls.push(`set:${capability}`);
			return appliedResult;
		},
		setProviders: async (providers) => {
			for (const capability of Object.keys(providers)) {
				calls.push(`set:${capability}`);
			}
			return appliedResult;
		},
		clearProvider: async (capability) => {
			calls.push(`clear:${capability}`);
			return appliedResult;
		},
		subscribeProviders: () => () => undefined,
		updateSettings: async () => appliedResult,
		upsertScene: async () => appliedResult,
		importMedia: async () => appliedResult,
		removeMedia: async () => appliedResult,
		reorderScenes: async () => appliedResult,
		setCurrentScene: async () => appliedResult,
		removeScene: async () => appliedResult,
		subscribeScenePatches: () => () => undefined,
		executeTimelineEdit: async () => {
			throw new Error("executeTimelineEdit not expected in this test");
		},
		describeRevision: () => 0,
		undoTimelineEdit: async () => {
			throw new Error("undoTimelineEdit not expected in this test");
		},
		redoTimelineEdit: async () => {
			throw new Error("redoTimelineEdit not expected in this test");
		},
	};
	manager.attachHeadlessSession(adapter);
	manager.updateProviderSelections({
		"runtime.media.codec/v1": {
			providerId: "org.rimecut.web-codec",
			capabilityVersion: "v1",
		},
	});
	await Promise.resolve();
	expect(calls).toEqual(["set:runtime.media.codec/v1"]);
	manager.updateProviderSelections({});
	await Promise.resolve();
	expect(calls).toEqual([
		"set:runtime.media.codec/v1",
		"clear:runtime.media.codec/v1",
	]);
});

test("provider-changed reconciliation updates local store without dispatch loop", () => {
	const editor = {
		save: { markDirty: () => undefined },
	} as unknown as EditorCore;
	const manager = new ProjectManager(editor);
	manager.setActiveProject({ project: baseProject });
	let reconcile:
		| ((
				providers: Record<
					string,
					{ providerId: string; capabilityVersion: string }
				>,
		  ) => void)
		| undefined;
	const dispatched: string[] = [];
	const adapter: HeadlessProjectAdapter = {
		historyOwner: Symbol("test-history"),
		executeProjectTransaction: async () => {
			throw new Error(
				"Project transactions are not used by this provider unit seam",
			);
		},
		getHistoryState: () => undefined,
		setProvider: async (capability) => {
			dispatched.push(capability);
			return appliedResult;
		},
		setProviders: async (providers) => {
			dispatched.push(...Object.keys(providers));
			return appliedResult;
		},
		clearProvider: async (capability) => {
			dispatched.push(capability);
			return appliedResult;
		},
		subscribeProviders: (listener) => {
			reconcile = listener;
			return () => undefined;
		},
		updateSettings: async () => appliedResult,
		upsertScene: async () => appliedResult,
		importMedia: async () => appliedResult,
		removeMedia: async () => appliedResult,
		reorderScenes: async () => appliedResult,
		setCurrentScene: async () => appliedResult,
		removeScene: async () => appliedResult,
		subscribeScenePatches: () => () => undefined,
		executeTimelineEdit: async () => {
			throw new Error("executeTimelineEdit not expected in this test");
		},
		describeRevision: () => 0,
		undoTimelineEdit: async () => {
			throw new Error("undoTimelineEdit not expected in this test");
		},
		redoTimelineEdit: async () => {
			throw new Error("redoTimelineEdit not expected in this test");
		},
	};
	manager.attachHeadlessSession(adapter);
	reconcile?.({
		"runtime.media.codec/v1": {
			providerId: "org.rimecut.web-codec",
			capabilityVersion: "v1",
		},
	});
	expect(manager.getActive().providers).toEqual({
		"runtime.media.codec/v1": {
			providerId: "org.rimecut.web-codec",
			capabilityVersion: "v1",
		},
	});
	expect(dispatched).toEqual([]);

	const updatedAt = manager.getActive().metadata.updatedAt;
	reconcile?.({
		"compute.tracking.track/v1": {
			providerId: "com.rimecut.tracking-yolov8n",
			capabilityVersion: "v1",
		},
	});
	expect(manager.getActive().providers?.["compute.tracking.track/v1"]).toEqual({
		providerId: "org.rimecut.tracking-yolov8n",
		capabilityVersion: "v1",
	});
	// Projection is representation only: no synthetic timestamp edit.
	expect(manager.getActive().metadata.updatedAt).toBe(updatedAt);
	expect(dispatched).toEqual([]);
});

test("project export pauses timeline playback before encoding", async () => {
	const rendererStates: boolean[] = [];
	const playbackCalls: string[] = [];
	const rendererProgress: number[] = [];
	let headlessExportCalls = 0;
	const editor = {
		getHeadlessSession: () =>
			({
				export: () => {
					headlessExportCalls += 1;
				},
			}) as unknown as HeadlessSession,
		playback: {
			play: () => playbackCalls.push("play"),
			pause: () => playbackCalls.push("pause"),
		},
		renderer: {
			exportProject: async ({
				onProgress,
			}: {
				onProgress?: (value: { progress: number }) => void;
			}) => {
				expect(playbackCalls).toEqual(["pause"]);
				rendererStates.push(true);
				onProgress?.({ progress: 0.5 });
				rendererProgress.push(0.5);
				rendererStates.push(false);
				return {
					success: true,
					output: {
						filename: "p.mp4",
						mimeType: "video/mp4",
						byteLength: () => 3,
						toBlob: async () => new Blob(),
						close: async () => {},
						discard: async () => {},
					},
				};
			},
		},
	} as unknown as EditorCore;
	const manager = new ProjectManager(editor);
	manager.setActiveProject({ project: baseProject });

	const result = await manager.export({
		options: { format: "mp4", quality: "balanced" },
	});

	expect(headlessExportCalls).toBe(0);
	expect(result.success).toBe(true);
	expect(result.output?.byteLength()).toBe(3);
	expect(rendererProgress).toEqual([0.5]);
	expect(manager.getExportState()).toMatchObject({
		isExporting: false,
		progress: 0.5,
	});
	expect(rendererStates).toEqual([true, false]);
	expect(playbackCalls).toEqual(["pause"]);
});

test("failed project export leaves timeline playback paused", async () => {
	const playbackCalls: string[] = [];
	const editor = {
		playback: {
			play: () => playbackCalls.push("play"),
			pause: () => playbackCalls.push("pause"),
		},
		renderer: {
			exportProject: async () => ({ success: false, error: "encode failed" }),
		},
	} as unknown as EditorCore;
	const manager = new ProjectManager(editor);
	manager.setActiveProject({ project: baseProject });

	const result = await manager.export({
		options: { format: "mp4", quality: "balanced" },
	});

	expect(result).toEqual({ success: false, error: "encode failed" });
	expect(manager.getExportState()).toEqual({
		isExporting: false,
		progress: 0,
		rtf: null,
		result,
	});
	expect(playbackCalls).toEqual(["pause"]);
});

test("project export tracks rolling 5s RTF in exportState and clears it on clearExportState", async () => {
	let clockMs = 1_000;
	const nowSpy = spyOn(performance, "now").mockImplementation(() => clockMs);
	const observedRtfs: Array<number | null> = [];
	const editor = {
		playback: {
			play: () => undefined,
			pause: () => undefined,
		},
		renderer: {
			exportProject: async ({
				onProgress,
			}: {
				onProgress?: (update: {
					progress: number;
					completedMicroseconds?: number;
					totalMicroseconds?: number;
					status?: "queued" | "running" | "succeeded";
				}) => void;
			}) => {
				onProgress?.({
					progress: 0,
					completedMicroseconds: 0,
					totalMicroseconds: 10_000_000,
					status: "running",
				});
				observedRtfs.push(manager.getExportState().rtf);

				// 1000ms wall for 2s output media => RTF = 0.5
				clockMs += 1_000;
				onProgress?.({
					progress: 0.2,
					completedMicroseconds: 2_000_000,
					totalMicroseconds: 10_000_000,
					status: "running",
				});
				observedRtfs.push(manager.getExportState().rtf);

				// 6000ms later: 6s wall for 3s output media => full 5s window has RTF = 2.0
				clockMs += 6_000;
				onProgress?.({
					progress: 0.5,
					completedMicroseconds: 5_000_000,
					totalMicroseconds: 10_000_000,
					status: "running",
				});
				observedRtfs.push(manager.getExportState().rtf);
				return { success: true };
			},
		},
	} as unknown as EditorCore;
	const manager = new ProjectManager(editor);
	manager.setActiveProject({ project: baseProject });

	try {
		const result = await manager.export({
			options: { format: "mp4", quality: "balanced" },
		});
		expect(result.success).toBe(true);
		expect(observedRtfs[0]).toBeNull();
		expect(observedRtfs[1]).toBeCloseTo(0.5, 6);
		expect(observedRtfs[2]).toBeCloseTo(2.0, 6);
		expect(manager.getExportState().rtf).toBeCloseTo(2.0, 6);

		manager.clearExportState();
		expect(manager.getExportState().rtf).toBeNull();
	} finally {
		nowSpy.mockRestore();
	}
});

test("renderer export remains available without a HeadlessSession", async () => {
	let rendererExportCalls = 0;
	const editor = {
		getHeadlessSession: () => null,
		playback: {
			play: () => undefined,
			pause: () => undefined,
		},
		renderer: {
			exportProject: async () => {
				rendererExportCalls += 1;
				return { success: true, buffer: new ArrayBuffer(0) };
			},
		},
	} as unknown as EditorCore;
	const manager = new ProjectManager(editor);
	manager.setActiveProject({ project: baseProject });

	const result = await manager.export({
		options: { format: "mp4", quality: "balanced" },
	});

	expect(result.success).toBe(true);
	expect(rendererExportCalls).toBe(1);
});

async function canonicalProjectFixture(renderSettings?: ProjectRenderSettings) {
	if (appliedResult.status !== "applied")
		throw new Error("Project fixture requires an applied document");
	const editor = Object.create(null) as EditorCore;
	let dirty = 0;
	Object.assign(editor, {
		save: { markDirty: () => dirty++ },
		playback: { getCurrentTime: () => 0 },
		timeline: { discardPreview: () => undefined },
		media: { getAssets: () => [] },
	});
	Object.assign(editor, {
		project: new ProjectManager(editor),
		scenes: new ScenesManager(editor),
		command: new CommandManager(editor),
		selection: new SelectionManager(editor),
	});
	editor.project.setActiveProject({ project: structuredClone(baseProject) });
	editor.scenes.initializeScenes({ scenes: [], currentSceneId: "" });
	const commands: ProjectCommand[] = [];
	const session = await createInMemoryEngine({
		projectTransactionExecutor: async (document, payload) =>
			JSON.parse(
				executeProjectTransactionJson(
					JSON.stringify(document),
					JSON.stringify(payload),
				),
			) as ProjectTransactionOutcome,
		projectTransactionHistoryExecutor: async (document, delta, direction) =>
			JSON.parse(
				reapplyProjectDocumentDeltaJson(
					JSON.stringify(document),
					JSON.stringify(delta),
					direction,
				),
			) as ProjectTransactionOutcome,
	}).openSession({
		document: {
			...appliedResult.document,
			media: [],
			timeline: { ...appliedResult.document.timeline, durationMicroseconds: 0 },
			...(renderSettings ? { renderSettings } : {}),
		},
	});
	const apply = session.apply.bind(session);
	session.apply = (command) => {
		commands.push(structuredClone(command));
		return apply(command);
	};
	const adapter = createHeadlessProjectAdapter(session);
	editor.scenes.attachHeadlessSession(adapter);
	editor.project.attachHeadlessSession(adapter);
	return {
		editor,
		manager: editor.project,
		session,
		commands,
		dirtyCount: () => dirty,
		dispose: async () => {
			editor.project.attachHeadlessSession(null);
			editor.scenes.attachHeadlessSession(null);
			await session.dispose();
		},
	};
}

test("settings commit through one native project transaction before canonical projection and history", async () => {
	const f = await canonicalProjectFixture();
	try {
		await f.manager.updateSettings({
			settings: { background: { type: "color", color: "#123456" } },
		});
		expect(f.commands).toHaveLength(1);
		expect(f.commands[0]?.kind).toBe("project.transaction");
		expect(f.manager.getActive().settings.background).toEqual({
			type: "color",
			color: "#123456",
		});
		expect(f.editor.command.historyLength).toBe(1);
		await f.editor.command.undo();
		await f.session.snapshot();
		expect(f.manager.getActive().settings.background).toEqual(
			baseProject.settings.background,
		);
		await f.editor.command.redo();
		await f.session.snapshot();
		expect(f.manager.getActive().settings.background).toEqual({
			type: "color",
			color: "#123456",
		});
	} finally {
		await f.dispose();
	}
});

test("failed native settings preserve the full project document and presentation history", async () => {
	const f = await canonicalProjectFixture();
	try {
		const before = await f.session.snapshot();
		const settings = structuredClone(f.manager.getActive().settings);
		await expect(
			f.manager.updateSettings({
				settings: { canvasSize: { width: 0, height: 720 } },
			}),
		).rejects.toThrow();
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.manager.getActive().settings).toEqual(settings);
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("active project rename updates the live native document without replacing pending settings from storage", async () => {
	const f = await canonicalProjectFixture();
	try {
		await f.manager.updateSettings({
			settings: { canvasSize: { width: 1280, height: 720 } },
		});
		await f.manager.renameProject({ id: "prj", name: "Canonical title" });
		expect((await f.session.snapshot()).metadata.title).toBe("Canonical title");
		expect(f.manager.getActive().metadata.name).toBe("Canonical title");
		expect(f.manager.getActive().settings.canvasSize).toEqual({
			width: 1280,
			height: 720,
		});
		await f.editor.command.undo();
		expect(f.manager.getActive().metadata.name).toBe("prj");
		expect(f.manager.getActive().settings.canvasSize).toEqual({
			width: 1280,
			height: 720,
		});
	} finally {
		await f.dispose();
	}
});

test("stale headless settings projection cannot dirty or change a navigated project", async () => {
	const dirtyCalls: string[] = [];
	const editor = {
		save: { markDirty: () => dirtyCalls.push("dirty") },
	} as unknown as EditorCore;
	const manager = new ProjectManager(editor);
	const session = await createInMemoryEngine().openSession({
		document: appliedResult.document,
	});
	const adapter = createHeadlessProjectAdapter(session);
	const subscribe = adapter.subscribeSettings;
	if (!subscribe) throw new Error("settings subscription missing");
	let observed = 0;
	adapter.subscribeSettings = (listener) =>
		subscribe((projection) => {
			observed++;
			listener(projection);
		});
	manager.setActiveProject({ project: baseProject });
	manager.attachHeadlessSession(adapter);

	const projectB = {
		...baseProject,
		metadata: { ...baseProject.metadata, id: "prj-b" },
		settings: {
			...baseProject.settings,
			fps: { numerator: 24, denominator: 1 },
		},
	} as TProject;
	manager.setActiveProject({ project: projectB });
	await adapter.updateSettings({ frameRateNumerator: 60 });
	await session.snapshot();
	expect(observed).toBe(1);

	expect(manager.getActive()).toBe(projectB);
	expect(dirtyCalls).toEqual([]);
	manager.attachHeadlessSession(null);
	await session.dispose();
});

test("project settings draft isolates timeline-derived updates", async () => {
	const calls: string[] = [];
	const editor = {
		save: { markDirty: () => calls.push("dirty") },
	} as unknown as EditorCore;
	const manager = new ProjectManager(editor);
	manager.setActiveProject({ project: baseProject });
	calls.length = 0;

	manager.beginSettingsDraft();
	await manager.updateSettings({
		settings: { background: { type: "color", color: "#123456" } },
		pushHistory: false,
	});

	expect(manager.getActive().settings.background).toEqual({
		type: "color",
		color: "#123456",
	});
	expect(calls).toEqual([]);
	manager.discardSettingsDraft();
	expect(manager.getActive().settings.background).toEqual(
		baseProject.settings.background,
	);
});

test("project settings draft exposes a stable active-project snapshot", async () => {
	const editor = {
		save: { markDirty: () => undefined },
	} as unknown as EditorCore;
	const manager = new ProjectManager(editor);
	manager.setActiveProject({ project: baseProject });
	manager.beginSettingsDraft();

	const first = manager.getActive();
	expect(manager.getActive()).toBe(first);
	expect(manager.getActiveOrNull()).toBe(first);

	await manager.updateSettings({
		settings: { background: { type: "color", color: "#123456" } },
		pushHistory: false,
	});
	const changed = manager.getActive();
	expect(changed).not.toBe(first);
	expect(manager.getActive()).toBe(changed);
	expect(manager.getActiveOrNull()).toBe(changed);
});

test("real native Session settings preserve nullable options and unknown render fields across partial UI transactions", async () => {
	const f = await canonicalProjectFixture({
		width: 1920,
		height: 1080,
		background: { type: "color", color: "#000000" },
		canvasSizeMode: "custom",
		lastCustomCanvasSize: null,
		originalCanvasSize: null,
		extensions: { plugin: { values: [null, true, 7] } },
		futureRenderOption: { version: 3 },
	});
	try {
		await f.manager.updateSettings({
			settings: { canvasSize: { width: 1280, height: 720 } },
		});
		await f.session.snapshot();
		expect(f.manager.getActive().settings).toEqual({
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 1280, height: 720 },
			background: { type: "color", color: "#000000" },
			canvasSizeMode: "custom",
			lastCustomCanvasSize: null,
			originalCanvasSize: null,
			extensions: { plugin: { values: [null, true, 7] } },
		});
		expect(
			(await f.session.snapshot()).renderSettings?.futureRenderOption,
		).toEqual({ version: 3 });
		const beforeDirty = f.dirtyCount();
		await f.manager.updateSettings({
			settings: { extensions: { plugin: { values: [null, false, 7] } } },
		});
		expect(f.dirtyCount()).toBeGreaterThan(beforeDirty);
		expect(f.manager.getActive().settings.extensions).toEqual({
			plugin: { values: [null, false, 7] },
		});
		await f.manager.updateSettings({
			settings: { fps: { numerator: 24, denominator: 1 } },
		});
		expect((await f.session.snapshot()).renderSettings).toEqual({
			width: 1280,
			height: 720,
			background: { type: "color", color: "#000000" },
			canvasSizeMode: "custom",
			lastCustomCanvasSize: null,
			originalCanvasSize: null,
			extensions: { plugin: { values: [null, false, 7] } },
			futureRenderOption: { version: 3 },
		});
	} finally {
		await f.dispose();
	}
});
test("Session undo removes optional settings introduced by an edit without leaving stale UI extensions", async () => {
	const manager = new ProjectManager({
		save: { markDirty: () => undefined },
	} as unknown as EditorCore);
	manager.setActiveProject({ project: structuredClone(baseProject) });
	const session = await createInMemoryEngine({
		editExecutor: async (document, command) => {
			const outcome = trimScenePayload(document, command);
			return outcome.status === "applied"
				? {
						...outcome,
						projectSettings: {
							renderSettings: {
								width: 1280,
								height: 720,
								background: { type: "color", color: "#123456" },
								canvasSizeMode: "custom",
								originalCanvasSize: null,
								lastCustomCanvasSize: null,
								extensions: { plugin: [null, true] },
							},
						},
					}
				: outcome;
		},
	}).openSession({
		document: {
			...appliedResult.document,
			scenes: [
				{
					sceneId: "main",
					ownerFeatureId: "rimecut.timeline",
					payloadSchemaVersion: 1,
					payloadHash: "0".repeat(64),
					payload: {
						id: "main",
						name: "Main",
						isMain: true,
						order: 0,
						tracks: {
							overlay: [],
							audio: [],
							main: {
								id: "main",
								name: "Main",
								type: "video",
								hidden: false,
								elements: [
									{
										id: "clip",
										type: "video",
										name: "Clip",
										startTime: 0,
										duration: 240000,
										trimStart: 0,
										trimEnd: 0,
										params: {},
										mediaId: "media",
										sourceDuration: 2400000,
									},
								],
							},
						},
						bookmarks: [],
						createdAt: "2026-10-13T00:00:00Z",
						updatedAt: "2026-10-13T00:00:00Z",
					},
				},
			],
		},
	});
	manager.attachHeadlessSession(createHeadlessProjectAdapter(session));
	try {
		const command = parseTimelineEditCommand({
			kind: "timeline.trim",
			commandId: "settings-edit",
			expectedRevision: 1,
			sceneId: "main",
			payload: { payloadVersion: 1, elementId: "clip", duration: 180000 },
		});
		if (!command) throw new Error("valid trim command rejected");
		expect((await session.executeEdit(command)).status).toBe("applied");
		await session.snapshot();
		expect(manager.getActive()?.settings.extensions).toEqual({
			plugin: [null, true],
		});
		expect((await session.undoEdit()).status).toBe("applied");
		await session.snapshot();
		expect(manager.getActive()?.settings).toEqual(baseProject.settings);
		expect(Object.hasOwn(manager.getActive()!.settings, "extensions")).toBe(
			false,
		);
		expect(
			Object.hasOwn(manager.getActive()!.settings, "originalCanvasSize"),
		).toBe(false);
		expect((await session.redoEdit()).status).toBe("applied");
		await session.snapshot();
		expect(manager.getActive()?.settings.extensions).toEqual({
			plugin: [null, true],
		});
		expect(manager.getActive()?.settings.originalCanvasSize).toBeNull();
	} finally {
		manager.attachHeadlessSession(null);
		await session.dispose();
	}
});

test("background presentation draft commits once and preserves earlier undo and redo", async () => {
	const f = await canonicalProjectFixture();
	try {
		await f.manager.updateSettings({
			settings: { background: { type: "color", color: "#0000ff" } },
		});
		const before = await f.session.snapshot();
		const dirty = f.dirtyCount();
		f.manager.beginSettingsDraft();
		await f.manager.updateSettings({
			settings: { background: { type: "color", color: "#00ff00" } },
			pushHistory: false,
		});
		expect(f.manager.getActive().settings.background).toEqual({
			type: "color",
			color: "#00ff00",
		});
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.dirtyCount()).toBe(dirty);
		expect(f.editor.command.historyLength).toBe(1);
		await f.manager.commitSettingsDraft();
		expect((await f.session.snapshot()).renderSettings?.background).toEqual({
			type: "color",
			color: "#00ff00",
		});
		expect(f.editor.command.historyLength).toBe(2);
		await f.editor.command.undo();
		expect(f.manager.getActive().settings.background).toEqual({
			type: "color",
			color: "#0000ff",
		});
		await f.editor.command.undo();
		expect(f.manager.getActive().settings.background).toEqual(
			baseProject.settings.background,
		);
		await f.editor.command.redo();
		await f.editor.command.redo();
		expect(f.manager.getActive().settings.background).toEqual({
			type: "color",
			color: "#00ff00",
		});
	} finally {
		await f.dispose();
	}
});

test("discarding or navigating away from a background draft never changes the canonical project", async () => {
	const f = await canonicalProjectFixture();
	try {
		const before = await f.session.snapshot();
		const dirty = f.dirtyCount();
		let notifications = 0;
		const unsubscribe = f.manager.subscribe(() => notifications++);
		f.manager.beginSettingsDraft();
		await f.manager.updateSettings({
			settings: { background: { type: "color", color: "#00ff00" } },
			pushHistory: false,
		});
		expect(notifications).toBe(1);
		f.manager.discardSettingsDraft();
		expect(notifications).toBe(2);
		expect(f.manager.getActive().settings.background).toEqual(
			baseProject.settings.background,
		);
		f.manager.beginSettingsDraft();
		await f.manager.updateSettings({
			settings: { background: { type: "color", color: "#ff0000" } },
			pushHistory: false,
		});
		const next = structuredClone(baseProject);
		next.metadata.id = "next-project";
		f.manager.setActiveProject({ project: next });
		expect(f.manager.getActive()).toBe(next);
		expect(f.manager.getSettingsDraft()).toBeNull();
		expect(await f.session.snapshot()).toEqual(before);
		expect(f.dirtyCount()).toBe(dirty);
		expect(f.editor.command.historyLength).toBe(0);
		unsubscribe();
	} finally {
		await f.dispose();
	}
});

test("a background settle that resolves after navigating away cannot publish to the new project", async () => {
	const f = await canonicalProjectFixture();
	try {
		const adapter = f.editor.scenes.getHeadlessAdapter();
		if (!adapter) throw new Error("expected an attached adapter");
		const original = adapter.executeProjectTransaction.bind(adapter);
		const deferred: { release?: () => void } = {};
		adapter.executeProjectTransaction = (payload, binding) =>
			new Promise((resolve, reject) => {
				deferred.release = () => {
					original(payload, binding).then(resolve, reject);
				};
			});

		f.manager.beginSettingsDraft();
		await f.manager.updateSettings({
			settings: { background: { type: "color", color: "#00ff00" } },
			pushHistory: false,
		});
		const settling = f.manager.commitSettingsDraft();

		const next = structuredClone(baseProject);
		next.metadata.id = "next-project";
		f.manager.setActiveProject({ project: next });
		deferred.release?.();

		await expect(settling).rejects.toThrow();
		expect(f.manager.getActive()).toBe(next);
		expect(f.manager.getSettingsDraft()).toBeNull();
		expect(f.editor.command.historyLength).toBe(0);
	} finally {
		await f.dispose();
	}
});

test("recognizes an in-flight cover save invalidated by undo", () => {
	const projectAtStart = {} as TProject;
	const currentProject = {} as TProject;

	expect(isCurrentProjectSave(projectAtStart, projectAtStart)).toBe(true);
	expect(isCurrentProjectSave(projectAtStart, currentProject)).toBe(false);
});
