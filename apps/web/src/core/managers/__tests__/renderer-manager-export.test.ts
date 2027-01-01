import { afterEach, expect, spyOn, test } from "bun:test";
import {
	CODEC_BACKEND_API_VERSION,
	type CodecCapabilities,
} from "@rimecut/api/plugin";
import type { ExportJobRequest, ProjectDocument } from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import { EditorCore } from "@/core";
import { DEFAULT_EXPORT_OPTIONS } from "@/lib/export/defaults";
import { featureRegistry } from "@/lib/plugins/registry";
import type { TProject } from "@/lib/project/types";
import { OPFSAdapter } from "@/services/storage/opfs-adapter";
import {
	audioElement,
	audioTrack,
	mt,
	sceneWithTracks,
	videoElement,
} from "@/test-utils/factories";
import { RendererManager } from "../renderer-manager";

const mainScene = sceneWithTracks({ overrides: { id: "main", isMain: true } });
const exportScene = sceneWithTracks({
	mainElements: [videoElement({ duration: mt(16.4) })],
	audioTracks: [
		audioTrack({ elements: [audioElement({ duration: mt(16.5) })] }),
	],
	overrides: { id: "template", isMain: false },
});
const project: TProject = {
	metadata: {
		id: "export-project",
		name: "Export scene",
		duration: mt(0),
		createdAt: new Date(0),
		updatedAt: new Date(0),
	},
	scenes: [mainScene, exportScene],
	currentSceneId: exportScene.id,
	version: 1,
	settings: {
		fps: { numerator: 30, denominator: 1 },
		canvasSize: { width: 1080, height: 1440 },
		background: { type: "color", color: "#000000" },
	},
};

const restore: Array<() => void> = [];
afterEach(() => {
	for (const reset of restore.splice(0).reverse()) reset();
});

async function setup(
	projectDuration: number,
	wrapped = false,
	empty = false,
	mainDuration = 0,
) {
	const selected = empty
		? sceneWithTracks({ overrides: { id: exportScene.id, isMain: false } })
		: exportScene;
	const document: ProjectDocument = {
		projectId: project.metadata.id,
		schemaVersion: 2,
		revision: { counter: 50, hash: "0".repeat(64) },
		metadata: {
			title: project.metadata.name,
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "windows", appVersion: "0.5.0" },
		},
		providers: {},
		timeline: {
			durationMicroseconds: projectDuration,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48000,
			channels: 2,
		},
		renderSettings: {
			width: 1080,
			height: 1440,
			background: { type: "color", color: "#000000" },
		},
		currentSceneId: selected.id,
		scenes: [
			sceneWithTracks({
				mainElements:
					mainDuration > 0
						? [videoElement({ duration: mt(mainDuration) })]
						: [],
				overrides: { id: mainScene.id, isMain: true },
			}),
			selected,
		].map((scene) => ({
			sceneId: scene.id,
			ownerFeatureId: "rimecut.timeline",
			payloadSchemaVersion: 1,
			payloadHash: "0".repeat(64),
			payload: JSON.parse(
				JSON.stringify(wrapped ? { scenePayload: scene } : scene),
			),
		})),
	};
	const requests: ExportJobRequest[] = [];
	const engine = createInMemoryEngine({
		exportJobFactory: ({ request }) => {
			requests.push(request);
			throw new Error("stop before encoder IO");
		},
	});
	const session = await engine.openSession({ document });
	const core = EditorCore.getInstance();
	const spies = [
		spyOn(core, "getHeadlessSession").mockReturnValue(session),
		spyOn(core.project, "getActive").mockReturnValue(project),
		// The captured document, rather than a live scene mirror, binds the range.
		spyOn(core.scenes, "getActiveScene").mockReturnValue(
			sceneWithTracks({
				mainElements: [videoElement({ duration: mt(1) })],
				overrides: { id: exportScene.id, isMain: false },
			}),
		),
		spyOn(OPFSAdapter.prototype, "remove").mockResolvedValue(),
	];
	restore.push(...spies.map((spy) => () => spy.mockRestore()));
	return { manager: new RendererManager(core), session, requests };
}

test.each([
	[0, false],
	[60_000_000, true],
] as const)("explicit scene export uses its snapshot span when project duration is %d", async (duration, wrapped) => {
	const { manager, session, requests } = await setup(duration, wrapped);
	try {
		await manager.exportProject({
			options: { ...DEFAULT_EXPORT_OPTIONS, sceneId: exportScene.id },
		});
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			sceneId: exportScene.id,
			documentRevision: 50,
			startMicroseconds: 0,
			endMicroseconds: 16_500_000,
		});
		expect((await session.snapshot()).timeline.durationMicroseconds).toBe(
			duration,
		);
		expect((await session.snapshot()).currentSceneId).toBe(exportScene.id);
	} finally {
		await session.dispose();
	}
});

test("rejects an empty explicit scene before starting an export job", async () => {
	const { manager, session, requests } = await setup(60_000_000, false, true);
	try {
		const result = await manager.exportProject({
			options: { ...DEFAULT_EXPORT_OPTIONS, sceneId: exportScene.id },
		});
		expect(result.success).toBe(false);
		expect(result.error).toContain("empty");
		expect(result.errorCode).toBe("scene-empty");
		expect(requests).toEqual([]);
	} finally {
		await session.dispose();
	}
});

test("project export reports an empty Main Scene even while viewing a populated scene", async () => {
	const { manager, session, requests } = await setup(0);
	try {
		const result = await manager.exportProject({
			options: DEFAULT_EXPORT_OPTIONS,
		});
		expect(result).toMatchObject({
			success: false,
			errorCode: "main-scene-empty",
		});
		expect(requests).toEqual([]);
	} finally {
		await session.dispose();
	}
});

test("project export targets Main Scene rather than the selected scene", async () => {
	const { manager, session, requests } = await setup(
		4_000_000,
		false,
		false,
		4,
	);
	try {
		await manager.exportProject({ options: DEFAULT_EXPORT_OPTIONS });
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			sceneId: mainScene.id,
			endMicroseconds: 4_000_000,
		});
		expect((await session.snapshot()).currentSceneId).toBe(exportScene.id);
	} finally {
		await session.dispose();
	}
});

test("a removed explicit scene fails without falling back to Main Scene", async () => {
	const { manager, session, requests } = await setup(
		4_000_000,
		false,
		false,
		4,
	);
	try {
		const result = await manager.exportProject({
			options: { ...DEFAULT_EXPORT_OPTIONS, sceneId: "removed" },
		});
		expect(result).toMatchObject({
			success: false,
			errorCode: "scene-not-found",
		});
		expect(requests).toEqual([]);
	} finally {
		await session.dispose();
	}
});

test("project export restores state after a thrown preparation error and permits retry", async () => {
	const core = EditorCore.getInstance();
	core.project.clearExportState();
	const renderer = spyOn(core.renderer, "exportProject")
		.mockRejectedValueOnce(new Error("snapshot unavailable"))
		.mockResolvedValueOnce({ success: false, errorCode: "main-scene-empty" });
	const pause = spyOn(core.playback, "pause").mockImplementation(() => {});
	restore.push(
		() => renderer.mockRestore(),
		() => pause.mockRestore(),
		() => core.project.clearExportState(),
	);
	const first = await core.project.export({ options: DEFAULT_EXPORT_OPTIONS });
	const failedState = core.project.getExportState();
	expect(first).toEqual({ success: false, error: "snapshot unavailable" });
	expect(failedState.isExporting).toBe(false);
	expect(failedState.result).toEqual(first);
	const next = await core.project.export({
		options: { ...DEFAULT_EXPORT_OPTIONS, sceneId: exportScene.id },
	});
	expect(next.errorCode).toBe("main-scene-empty");
	expect(renderer).toHaveBeenLastCalledWith(
		expect.objectContaining({
			options: expect.objectContaining({ sceneId: exportScene.id }),
		}),
	);
	expect(core.project.getExportState().isExporting).toBe(false);
});

test("failed scratch cleanup releases renderer export ownership", async () => {
	const { manager, session } = await setup(0);
	const remove = spyOn(OPFSAdapter.prototype, "remove").mockRejectedValue(
		new Error("scratch cleanup failed"),
	);
	try {
		await expect(
			manager.exportProject({
				options: { ...DEFAULT_EXPORT_OPTIONS, sceneId: exportScene.id },
			}),
		).rejects.toThrow("scratch cleanup failed");
		expect(manager.isExporting).toBe(false);
	} finally {
		remove.mockRestore();
		await session.dispose();
	}
});

test("a second export cannot replace the status or cancellation owner of a running export", async () => {
	const core = EditorCore.getInstance();
	core.project.clearExportState();
	const pending =
		Promise.withResolvers<
			Awaited<ReturnType<typeof core.renderer.exportProject>>
		>();
	const renderer = spyOn(core.renderer, "exportProject").mockImplementation(
		() => pending.promise,
	);
	const pause = spyOn(core.playback, "pause").mockImplementation(() => {});
	restore.push(
		() => renderer.mockRestore(),
		() => pause.mockRestore(),
		() => core.project.clearExportState(),
	);
	const first = core.project.export({ options: DEFAULT_EXPORT_OPTIONS });
	try {
		const second = await core.project.export({
			options: { ...DEFAULT_EXPORT_OPTIONS, sceneId: exportScene.id },
		});
		expect(second.success).toBe(false);
		expect(renderer).toHaveBeenCalledTimes(1);
		expect(core.project.getExportState().isExporting).toBe(true);
	} finally {
		pending.resolve({ success: false, cancelled: true });
		await first;
	}
	expect(core.project.getExportState().isExporting).toBe(false);
});

test("exportProject falls back per-job to web when active native backend lacks encode capability, without mutating global selection", async () => {
	const { manager, session, requests } = await setup(
		4_000_000,
		false,
		false,
		4,
	);
	const router = featureRegistry.getCodecBackendRouter();
	const capabilities: CodecCapabilities = {
		protocolVersion: 4,
		platform: "windows",
		decode: {
			available: true,
			codecs: ["h264", "hevc"],
			sourceKinds: ["file", "native-path"],
			gpuInterop: "d3d11",
			dualTrack: true,
		},
		encode: {
			available: false,
			codecs: [],
			containers: [],
			audioMux: false,
			gpuInput: false,
		},
	};
	expect(
		router.register({
			id: "native",
			binding: "native",
			apiVersion: CODEC_BACKEND_API_VERSION,
			capabilities: () => capabilities,
		}),
	).toBe(true);
	expect(await router.select("native")).toBe(true);
	try {
		await manager.exportProject({ options: DEFAULT_EXPORT_OPTIONS });
		expect(requests).toHaveLength(1);
		expect(requests[0]?.encoderConfig).toMatchObject({ backend: "web" });
		expect(router.getSnapshot().selected).toBe("native");

		// Explicit per-job override still passes through for diagnostic/headless callers.
		await manager.exportProject({
			options: { ...DEFAULT_EXPORT_OPTIONS, backend: "native" },
		});
		expect(requests).toHaveLength(2);
		expect(requests[1]?.encoderConfig).toMatchObject({ backend: "native" });
	} finally {
		if (router.get("web")) {
			await router.select("web");
		}
		await router.unregister("native");
		await session.dispose();
	}
});

test("exportProject forwards completed/total output microseconds and status for live RTF tracking (including retimed timeline duration)", async () => {
	// Source clip is 20s sped up 2x => 10s final timeline duration (element.duration = 10s)
	const retimedScene = sceneWithTracks({
		mainElements: [
			videoElement({
				duration: mt(10),
				retime: { mode: "constant", rate: 2 },
			}),
		],
		overrides: { id: "retimed", isMain: false },
	});
	const document: ProjectDocument = {
		projectId: project.metadata.id,
		schemaVersion: 2,
		revision: { counter: 51, hash: "0".repeat(64) },
		metadata: {
			title: project.metadata.name,
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "windows", appVersion: "0.5.0" },
		},
		providers: {},
		timeline: {
			durationMicroseconds: 20_000_000,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48000,
			channels: 2,
		},
		renderSettings: {
			width: 1080,
			height: 1440,
			background: { type: "color", color: "#000000" },
		},
		currentSceneId: retimedScene.id,
		scenes: [
			{
				sceneId: retimedScene.id,
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: "0".repeat(64),
				payload: JSON.parse(JSON.stringify(retimedScene)),
			},
		],
	};
	const engine = createInMemoryEngine({
		exportJobFactory: ({ request }) => {
			let status: "queued" | "running" | "succeeded" = "queued";
			const listeners = new Set<
				(update: {
					jobId: string;
					status: "queued" | "running" | "succeeded";
					completedMicroseconds: number;
					totalMicroseconds: number;
				}) => void
			>();
			const totalMicroseconds =
				request.endMicroseconds - request.startMicroseconds;
			return {
				jobId: request.jobId,
				get status() {
					return status;
				},
				cancel: async () => {},
				progress: (listener) => {
					listeners.add(listener);
					listener({
						jobId: request.jobId,
						status,
						completedMicroseconds: 0,
						totalMicroseconds,
					});
					return { unsubscribe: () => listeners.delete(listener) };
				},
				result: async () => {
					status = "running";
					for (const listener of listeners) {
						listener({
							jobId: request.jobId,
							status,
							completedMicroseconds: 5_000_000,
							totalMicroseconds,
						});
					}
					status = "succeeded";
					return {
						jobId: request.jobId,
						status: "failed",
						error: {
							code: "export-failed",
							message: "stop after progress check",
						},
					};
				},
			};
		},
	});
	const session = await engine.openSession({ document });
	const core = EditorCore.getInstance();
	const spies = [
		spyOn(core, "getHeadlessSession").mockReturnValue(session),
		spyOn(core.project, "getActive").mockReturnValue(project),
		spyOn(OPFSAdapter.prototype, "remove").mockResolvedValue(),
	];
	restore.push(...spies.map((spy) => () => spy.mockRestore()));
	const manager = new RendererManager(core);
	const updates: Array<{
		progress: number;
		completedMicroseconds?: number;
		totalMicroseconds?: number;
		status?: string;
	}> = [];
	try {
		await manager.exportProject({
			options: { ...DEFAULT_EXPORT_OPTIONS, sceneId: retimedScene.id },
			onProgress: (update) => updates.push(update),
		});
		expect(updates).toEqual([
			{
				progress: 0,
				completedMicroseconds: 0,
				totalMicroseconds: 10_000_000,
				status: "queued",
			},
			{
				progress: 0.5,
				completedMicroseconds: 5_000_000,
				totalMicroseconds: 10_000_000,
				status: "running",
			},
		]);
	} finally {
		await session.dispose();
	}
});
