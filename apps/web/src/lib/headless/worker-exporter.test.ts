import { expect, mock, spyOn, test } from "bun:test";
import type {
	ExportJobRequest,
	ExportProgressUpdate,
	ProjectDocument,
} from "@rimecut/api/headless";
import type { FrameRate } from "rimecut-wasm";
import { SceneExporter } from "../../services/renderer/scene-exporter";
import {
	createWorkerExportJob,
	resolveWorkerExportSettings,
	runWorkerExport,
} from "./worker-exporter";

const document = {
	projectId: "p",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "p",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "web", appVersion: "0.4.0" },
	},
	providers: {
		"runtime.media.codec/v1": {
			providerId: "org.rimecut.web-codec",
			capabilityVersion: "v1",
		},
	},
	timeline: {
		durationMicroseconds: 1_000,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48000,
		channels: 2,
	},
	renderSettings: {
		width: 1920,
		height: 1080,
		background: { type: "color", color: "#000000" },
	},
	scenes: [
		{
			sceneId: "scene",
			ownerFeatureId: "rimecut.timeline",
			payloadSchemaVersion: 1,
			payloadHash: "0".repeat(64),
			payload: {},
		},
	],
} satisfies ProjectDocument;

function poolRequest(
	overrides: Partial<ExportJobRequest> = {},
): ExportJobRequest {
	return {
		sessionId: "s",
		jobId: "j",
		sceneId: "scene",
		destination: { mediaId: "out", kind: "pool", locator: "p/out.mp4" },
		startMicroseconds: 0,
		endMicroseconds: 1_000,
		encoderConfig: { includeAudio: true, audioSampleRate: 48000 },
		...overrides,
	} satisfies ExportJobRequest;
}

test("Web Worker export rejects non-pool destinations without starting the encoder", async () => {
	const exportSpy = spyOn(SceneExporter.prototype, "export");
	try {
		const result = await runWorkerExport(
			document,
			poolRequest({
				destination: {
					mediaId: "out",
					kind: "native-path",
					locator: "/tmp/out.mp4",
				},
				encoderConfig: { includeAudio: false },
			}),
			[],
			new AbortController().signal,
		);
		expect(result.status).toBe("failed");
		expect(result.error?.code).toBe("export-failed");
		expect(result.error?.message).toBe(
			"Web Worker export destination must use pool storage",
		);
		expect(exportSpy).not.toHaveBeenCalled();
	} finally {
		exportSpy.mockRestore();
	}
});

test("destination rejection after audio setup releases the acquired audio source without masking the failure", async () => {
	const dispose = mock(async () => {
		throw new Error("audio dispose failed");
	});
	const createExportAudio = mock(async () => ({
		sampleRate: 48000,
		renderSamples: async () => ({
			samples: new Float32Array(0),
			numberOfChannels: 2,
			sampleRate: 48000,
		}),
		dispose,
	}));
	const result = await runWorkerExport(
		document,
		poolRequest({
			destination: {
				mediaId: "out",
				kind: "native-path",
				locator: "/tmp/out.mp4",
			},
		}),
		[],
		new AbortController().signal,
		undefined,
		createExportAudio,
	);
	expect(createExportAudio).toHaveBeenCalledTimes(1);
	expect(result.status).toBe("failed");
	expect(result.error?.message).toBe(
		"Web Worker export destination must use pool storage",
	);
	expect(dispose).toHaveBeenCalledTimes(1);
});

test("page audio factory rejection becomes a Rust-owned terminal failure", async () => {
	const createExportAudio = mock(async () => {
		throw new Error("page audio setup failed");
	});
	const result = await runWorkerExport(
		document,
		poolRequest(),
		[],
		new AbortController().signal,
		undefined,
		createExportAudio,
	);
	expect(createExportAudio).toHaveBeenCalledTimes(1);
	expect(result.status).toBe("failed");
	expect(result.error?.code).toBe("export-failed");
	expect(result.error?.message).toBe("page audio setup failed");
});

test("cancellation wins before host setup starts", async () => {
	const createExportAudio = mock(async () => {
		throw new Error("host audio must not be acquired after cancellation");
	});
	const aborted = new AbortController();
	aborted.abort();
	const result = await runWorkerExport(
		document,
		poolRequest(),
		[],
		aborted.signal,
		undefined,
		createExportAudio,
	);
	expect(result).toEqual({ jobId: "j", status: "cancelled" });
	expect(createExportAudio).not.toHaveBeenCalled();
});

test("factory binds the request revision before any host setup", () => {
	expect(() =>
		createWorkerExportJob({
			request: poolRequest({ documentRevision: 99 }),
			document,
			providerSet: document.providers,
		}),
	).toThrow(/revision/);
});

test("an unpinned project exports with active codec leases without persisting defaults", async () => {
	const authored = { ...document, providers: {} } satisfies ProjectDocument;
	const before = structuredClone(authored);
	const job = createWorkerExportJob(
		{
			request: poolRequest(),
			document: authored,
			providerSet: document.providers,
		},
		async () => {
			throw new Error("audio unavailable after codec binding");
		},
	);
	const result = await job.result();
	expect(result.status).toBe("failed");
	expect(result.error?.message).toBe("audio unavailable after codec binding");
	expect(job.status).toBe("failed");
	expect(authored).toEqual(before);
});

test("failed progress, job status and result agree for existing and late subscribers", async () => {
	const job = createWorkerExportJob(
		{ request: poolRequest(), document, providerSet: document.providers },
		async () => {
			throw new Error("audio setup unavailable");
		},
	);
	const updates: ExportProgressUpdate[] = [];
	const subscription = job.progress((update) => updates.push(update));

	const result = await job.result();
	subscription.unsubscribe();
	expect(updates.map((update) => update.status)).toEqual([
		"queued",
		"running",
		"failed",
	]);

	expect(job.status).toBe("failed");
	expect(result.status).toBe("failed");
	expect(result.error?.message).toBe("audio setup unavailable");
	const terminal = updates.at(-1);
	expect(terminal?.status).toBe("failed");
	expect(terminal?.error).toEqual(result.error);
	expect(terminal?.completedMicroseconds).toBe(0);
	expect(terminal?.totalMicroseconds).toBe(1_000);

	const late: ExportProgressUpdate[] = [];
	job.progress((update) => late.push(update));
	expect(late).toEqual(updates.slice(-1));
});

test("worker export resolves request encoder configuration", async () => {
	const request = poolRequest({
		encoderConfig: {
			format: "mp4-hevc",
			quality: "high",
			fps: { numerator: 24, denominator: 1 } satisfies FrameRate,
			includeAudio: true,
			resolutionHeight: 720,
		},
	});

	await expect(
		resolveWorkerExportSettings({ document, request }),
	).resolves.toEqual({
		format: "mp4-hevc",
		quality: "high",
		fps: { numerator: 24, denominator: 1 },
		includeAudio: true,
		width: 1280,
		height: 720,
		positionScale: 2 / 3,
	});
});
