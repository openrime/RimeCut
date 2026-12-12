import { describe, expect, test } from "bun:test";
import type {
	ExportJobRequest,
	ExportJobStatus,
	ExportProgressUpdate,
	ExportResult,
	MediaSourceDescriptor,
	ProjectDocument,
	SessionDescriptor,
} from "@rimecut/api/headless";
import {
	TauriHeadlessEngine,
	type TauriExportTimers,
	type TauriInvoke,
} from "./tauri-engine";
import { createTauriRelayEngine } from "./tauri-relay-engine";
import type { RelayMessage } from "./tauri-relay-engine";
import { createRelayHost } from "./relay-host";

const document: ProjectDocument = {
	projectId: "relay-project",
	schemaVersion: 2,
	revision: { counter: 4, hash: "4".repeat(64) },
	metadata: {
		title: "Relay",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "windows", appVersion: "0.5.0" },
	},
	providers: {},
	timeline: {
		durationMicroseconds: 1_000_000,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48_000,
		channels: 2,
	},
	scenes: [],
};

const sessionDescriptor: SessionDescriptor = {
	sessionId: "relay-session",
	state: "ready",
	projectId: document.projectId,
	revision: document.revision,
	providers: {},
};

const outputDestination: MediaSourceDescriptor = {
	mediaId: "output",
	kind: "native-path",
	locator: "output.mp4",
};

function exportRequest(jobId: string): ExportJobRequest {
	return {
		sessionId: sessionDescriptor.sessionId,
		jobId,
		sceneId: "scene",
		destination: outputDestination,
		startMicroseconds: 0,
		endMicroseconds: 1_000_000,
		documentRevision: 4,
	};
}

class PortEndpoint {
	peer!: PortEndpoint;
	readonly listeners = new Set<(event: MessageEvent<RelayMessage>) => void>();
	readonly sent: RelayMessage[] = [];
	closed = false;
	postMessage(message: RelayMessage): void {
		this.sent.push(message);
		const peer = this.peer;
		if (peer.closed) return;
		for (const listener of [...peer.listeners])
			listener({ data: message } as MessageEvent<RelayMessage>);
	}
	addEventListener(
		_type: "message",
		listener: (event: MessageEvent<RelayMessage>) => void,
	): void {
		this.listeners.add(listener);
	}
	start(): void {}
	close(): void {
		this.closed = true;
	}
}

interface NativeJob {
	readonly request: ExportJobRequest;
	status: ExportJobStatus;
	completedMicroseconds: number;
	cancelRequested: boolean;
	readonly totalMicroseconds: number;
	readonly terminal: PromiseWithResolvers<void>;
}

class ManualTimers implements TauriExportTimers {
	private readonly pending = new Set<{ callback: () => void }>();
	schedule(callback: () => void): unknown {
		const handle = { callback };
		this.pending.add(handle);
		return handle;
	}
	cancel(handle: unknown): void {
		this.pending.delete(handle as { callback: () => void });
	}
	get scheduled(): number {
		return this.pending.size;
	}
	/** Run every timer scheduled before this call once, then settle. */
	async advance(): Promise<void> {
		const ready = [...this.pending];
		this.pending.clear();
		for (const handle of ready) handle.callback();
		await flush();
	}
}

function createHarness(options: { autoTerminalOnCancel?: boolean } = {}) {
	const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
	const jobs = new Map<string, NativeJob>();
	const invoke: TauriInvoke = async <T>(
		cmd: string,
		args?: Record<string, unknown>,
	): Promise<T> => {
		calls.push({ cmd, args });
		if (cmd === "headless_open_session") return sessionDescriptor as T;
		if (cmd === "headless_snapshot") return document as T;
		if (cmd === "headless_export_start") {
			const request = (args as { request: ExportJobRequest }).request;
			if (jobs.has(request.jobId))
				throw {
					code: "export-failed",
					message: `export job already exists: ${request.jobId}`,
				};
			jobs.set(request.jobId, {
				request,
				status: "running",
				completedMicroseconds: 0,
				cancelRequested: false,
				totalMicroseconds: request.endMicroseconds - request.startMicroseconds,
				terminal: Promise.withResolvers<void>(),
			});
			return "running" as T;
		}
		if (cmd === "headless_export_progress") {
			const jobId = (args as { jobId: string }).jobId;
			const job = jobs.get(jobId);
			if (!job) throw new Error(`unknown job ${jobId}`);
			return {
				jobId,
				status: job.cancelRequested ? "cancelled" : job.status,
				completedMicroseconds: job.completedMicroseconds,
				totalMicroseconds: job.totalMicroseconds,
			} as T;
		}
		if (cmd === "headless_export_cancel") {
			const jobId = (args as { jobId: string }).jobId;
			const job = jobs.get(jobId);
			if (!job) throw new Error(`unknown job ${jobId}`);
			job.cancelRequested = true;
			if (options.autoTerminalOnCancel) job.terminal.resolve();
			return undefined as T;
		}
		if (cmd === "headless_export_result") {
			const jobId = (args as { jobId: string }).jobId;
			const job = jobs.get(jobId);
			if (!job) throw new Error(`unknown job ${jobId}`);
			await job.terminal.promise;
			return {
				jobId,
				status: job.cancelRequested ? "cancelled" : "succeeded",
			} as T;
		}
		if (cmd === "headless_dispose") {
			for (const job of jobs.values()) {
				job.cancelRequested = true;
				job.terminal.resolve();
			}
			return undefined as T;
		}
		throw new Error(`unexpected command ${cmd}`);
	};
	const timers = new ManualTimers();
	const native = new TauriHeadlessEngine({
		invoke,
		capabilities: [],
		listen: async () => () => {},
		exportTimers: timers,
	});
	const client = new PortEndpoint();
	const server = new PortEndpoint();
	client.peer = server;
	server.peer = client;
	const hostMessages: Array<{ id: number; ok: boolean }> = [];
	const host = createRelayHost(
		native,
		(message) => {
			if ("id" in message) hostMessages.push(message);
			server.postMessage(message);
		},
		{ invoke },
	);
	server.addEventListener("message", (event) => {
		void host.dispatch(event.data);
	});
	server.start();
	const relay = createTauriRelayEngine(client);
	const finish = (jobId: string, status: "succeeded" | "cancelled") => {
		const job = jobs.get(jobId);
		if (!job) throw new Error(`unknown job ${jobId}`);
		job.status = status;
		if (status === "succeeded")
			job.completedMicroseconds = job.totalMicroseconds;
		job.terminal.resolve();
	};
	return { calls, jobs, host, hostMessages, relay, finish, timers };
}

async function flush(): Promise<void> {
	for (let index = 0; index < 200; index += 1) await Promise.resolve();
}

describe("Tauri relay exports", () => {
	test("starts the adapter-facing job, replays progress and cancel waits for terminal", async () => {
		const harness = createHarness();
		try {
			const session = await harness.relay.openSession({ document });
			const job = session.export(exportRequest("relay-job"));
			const updates: ExportProgressUpdate[] = [];
			job.progress((update) => updates.push(update));
			expect(job.jobId).toBe("relay-job");
			expect(updates[0]).toMatchObject({
				jobId: "relay-job",
				status: "queued",
				totalMicroseconds: 1_000_000,
			});

			const resultPromise = job.result();
			await flush();
			expect(
				harness.calls.some((entry) => entry.cmd === "headless_export_start"),
			).toBe(true);
			expect(() => session.export(exportRequest("relay-job"))).toThrow();

			await harness.host.dispatch({
				id: 9_001,
				method: "export",
				payload: {
					sessionId: sessionDescriptor.sessionId,
					request: exportRequest("relay-job"),
				},
			});
			const duplicate = harness.hostMessages.find(
				(entry) => entry.id === 9_001,
			);
			expect(duplicate?.ok).toBe(false);
			expect(harness.jobs.size).toBe(1);

			const nativeJob = harness.jobs.get("relay-job");
			if (!nativeJob) throw new Error("native job was not created");
			nativeJob.completedMicroseconds = 250_000;
			await harness.timers.advance();
			expect(
				updates.some((update) => update.completedMicroseconds === 250_000),
			).toBe(true);
			const replayed: ExportProgressUpdate[] = [];
			job.progress((update) => replayed.push(update));
			expect(replayed[0]?.completedMicroseconds).toBe(250_000);
			expect(replayed[0]?.status).toBe("running");

			let cancelled = false;
			const cancellation = job.cancel().then(() => {
				cancelled = true;
			});
			await flush();
			expect(
				harness.calls.some((entry) => entry.cmd === "headless_export_cancel"),
			).toBe(true);
			expect(cancelled).toBe(false);
			harness.finish("relay-job", "cancelled");
			const result: ExportResult = await resultPromise;
			await cancellation;
			expect(result.status).toBe("cancelled");
			expect(cancelled).toBe(true);
			expect(job.status).toBe("cancelled");
			expect(
				harness.calls.filter((entry) => entry.cmd === "headless_export_start"),
			).toHaveLength(1);

			await session.dispose();
			await flush();
			expect(
				harness.calls.some((entry) => entry.cmd === "headless_dispose"),
			).toBe(true);
		} finally {
			harness.relay.close();
		}
	});

	test("dispose cancels and drains a pending export before releasing the session", async () => {
		const harness = createHarness();
		try {
			const session = await harness.relay.openSession({ document });
			const job = session.export(exportRequest("dispose-job"));
			const resultPromise = job.result();
			await flush();
			expect(
				harness.calls.some((entry) => entry.cmd === "headless_export_start"),
			).toBe(true);
			let disposed = false;
			const disposal = session.dispose().then(() => {
				disposed = true;
			});
			await flush();
			expect(
				harness.calls.some((entry) => entry.cmd === "headless_export_cancel"),
			).toBe(true);
			expect(disposed).toBe(false);
			expect(
				harness.calls.some((entry) => entry.cmd === "headless_dispose"),
			).toBe(false);

			harness.finish("dispose-job", "cancelled");
			const result = await resultPromise;
			await disposal;
			expect(result.status).toBe("cancelled");
			expect(disposed).toBe(true);
			expect(
				harness.calls.some((entry) => entry.cmd === "headless_dispose"),
			).toBe(true);

			const pollsAtDispose = harness.calls.filter(
				(entry) => entry.cmd === "headless_export_progress",
			).length;
			expect(harness.timers.scheduled).toBe(0);
			await harness.timers.advance();
			expect(
				harness.calls.filter(
					(entry) => entry.cmd === "headless_export_progress",
				),
			).toHaveLength(pollsAtDispose);
		} finally {
			harness.relay.close();
		}
	});

	test("does not restage a public fallback pool result", async () => {
		const calls: string[] = [];
		const invoke: TauriInvoke = async <T>(cmd: string): Promise<T> => {
			calls.push(cmd);
			if (cmd === "headless_open_session") return sessionDescriptor as T;
			if (cmd === "headless_snapshot") return document as T;
			if (cmd === "headless_export_start")
				throw {
					code: "provider-unavailable",
					message: "native codec unavailable",
					detail: { fallback: "public-web" },
				};
			if (cmd === "headless_export_stage")
				throw new Error("fallback pool output must not be staged again");
			if (cmd === "headless_dispose") return undefined as T;
			throw new Error(`unexpected command ${cmd}`);
		};
		const engine = new TauriHeadlessEngine({
			invoke,
			capabilities: [],
			listen: async () => () => {},
			publicExportFallback: ({ request }) => ({
				jobId: request.jobId,
				status: "succeeded",
				async cancel() {},
				progress() {
					return { unsubscribe() {} };
				},
				async result() {
					return {
						jobId: request.jobId,
						status: "succeeded",
						output: {
							destination: request.destination,
							mimeType: "video/mp4",
							byteLength: 4,
							providerId: "org.rimecut.web-codec",
						},
					};
				},
			}),
		});
		const messages: Array<{ id: number; ok: boolean; value?: unknown }> = [];
		const host = createRelayHost(
			engine,
			(message) => {
				if ("id" in message) messages.push(message);
			},
			{ invoke },
		);
		await host.dispatch({
			id: 1,
			method: "openSession",
			payload: { document },
		});
		const request = {
			...exportRequest("fallback-pool"),
			destination: {
				mediaId: "output",
				kind: "pool",
				locator: "media/key",
			} satisfies MediaSourceDescriptor,
		};
		await host.dispatch({
			id: 2,
			method: "export",
			payload: { sessionId: sessionDescriptor.sessionId, request },
		});
		await host.dispatch({
			id: 3,
			method: "exportResult",
			payload: {
				sessionId: sessionDescriptor.sessionId,
				jobId: request.jobId,
			},
		});
		const response = messages.find((entry) => entry.id === 3);
		const value = response?.value as ExportResult | undefined;
		expect(response?.ok).toBe(true);
		expect(value?.status).toBe("succeeded");
		expect(calls).toContain("headless_export_start");
		expect(calls).not.toContain("headless_export_stage");
		await host.dispose();
	});
});
