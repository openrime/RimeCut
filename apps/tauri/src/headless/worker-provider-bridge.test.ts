import { expect, test } from "bun:test";
import type {
	HeadlessEngine,
	HeadlessSession,
	ProjectDocument,
	SessionOpenOptions,
} from "@rimecut/api/headless";
import {
	getActiveProviderLease,
	type RuntimeProviderFactory,
} from "@rimecut/api/headless/host";
import { createRelayHost } from "./relay-host";
import { createProviderAwareRuntime } from "./provider-runtime";
import {
	createTauriRelayEngine,
	type RelayMessage,
	type RelayRequest,
} from "./tauri-relay-engine";
import { createWorkerProviderHost } from "./worker-provider-host";
import type { WorkerProviderRequest } from "./worker-provider-protocol";

test("native selection awaits real Worker leases without blocking completions; sessions isolate cleanup", async () => {
	const descriptor = {
		capability: "vision.tracking.point/v1",
		providerId: "test.worker",
		capabilityVersion: "v1",
		priority: "fallback" as const,
		platforms: ["windows" as const],
	};
	const log: string[] = [];
	const factory = {
		descriptor,
		acquire: async ({ sessionId }) => ({
			descriptor,
			implementation: { sessionId },
			activate: async () => {
				log.push(`activate:${sessionId}`);
			},
			drain: async () => {},
			deactivate: async () => {},
			dispose: async () => {
				log.push(`release:${sessionId}`);
			},
		}),
	} as RuntimeProviderFactory;
	const providerHost = createWorkerProviderHost([factory], "windows");
	let receive: (event: MessageEvent<RelayMessage>) => void = () => {};
	const port = {
		postMessage: (request: RelayRequest) => {
			void host.dispatch(request);
		},
		addEventListener: (_: string, listener: typeof receive) => {
			receive = listener;
		},
		start() {},
		close() {},
	};
	const listeners = new Map<string, (request: WorkerProviderRequest) => void>();
	const completions = new Map<
		string,
		{ resolve: () => void; reject: (error: unknown) => void }
	>();
	let sequence = 0;
	let opens = 0;
	const channels = new Map<string, string>();
	const lifecycle = (
		sessionId: string,
		operation: WorkerProviderRequest["operation"],
	) =>
		new Promise<void>((resolve, reject) => {
			const requestId = String(++sequence);
			completions.set(requestId, { resolve, reject });
			const channel = channels.get(sessionId);
			const listener = channel ? listeners.get(channel) : undefined;
			if (!listener) throw new Error("missing session provider listener");
			listener({
				sessionId,
				requestId,
				leaseId: sessionId,
				descriptor,
				operation,
			});
		});
	const native = {
		listCapabilities: () => [],
		openSession: async (
			options: SessionOpenOptions & { workerProviders: { channel: string } },
		) => {
			const sessionId = `s${++opens}`;
			channels.set(sessionId, options.workerProviders.channel);
			await lifecycle(sessionId, "acquire");
			await lifecycle(sessionId, "activate");
			const desc = {
				sessionId,
				state: "ready",
				projectId: "p",
				revision: { counter: 0, hash: "0".repeat(64) },
				providers: {},
			};
			return {
				describe: () => desc,
				subscribe: () => ({ unsubscribe() {} }),
				selectProvider: async () => {
					return {
						status: "applied",
						nextRevision: { ...desc.revision, counter: 1 },
						patch: { ops: [] },
					};
				},
				dispose: async () => {
					log.push(`native:${sessionId}`);
					await lifecycle(sessionId, "dispose");
				},
			} as unknown as HeadlessSession;
		},
	} as unknown as HeadlessEngine;
	const host = createRelayHost(
		native,
		(message) => receive({ data: message } as MessageEvent<RelayMessage>),
		{
			listen: async (event, handler) => {
				listeners.set(
					event,
					handler as (request: WorkerProviderRequest) => void,
				);
				return () => {
					listeners.delete(event);
				};
			},
			invoke: async (command, args) => {
				if (command === "headless_register_worker_providers")
					expect(
						listeners.has(
							`rimecut:headless:worker-provider:${args?.sessionId}`,
						),
					).toBe(true);
				else if (command === "headless_complete_worker_provider") {
					const done = completions.get(args?.requestId as string);
					if (!done) throw new Error("unknown completion request");
					if (args?.error) done.reject(args?.error);
					else done.resolve();
				} else throw new Error(command);
				return undefined as never;
			},
		},
	);
	const relay = createTauriRelayEngine(port, [], { providerHost });
	const first = await relay.openSession({ document: {} as ProjectDocument });
	const second = await relay.openSession({ document: {} as ProjectDocument });
	await first.selectProvider({
		capability: "vision.tracking.point/v1",
		providerId: "test.worker",
	});
	await second.selectProvider({
		capability: "vision.tracking.point/v1",
		providerId: "test.worker",
	});
	expect(
		getActiveProviderLease(first, "vision.tracking.point/v1")?.implementation,
	).toEqual({
		sessionId: "s1",
	});
	expect(opens).toBe(2);
	await first.dispose();
	expect(log.indexOf("native:s1")).toBeLessThan(log.indexOf("release:s1"));
	expect(
		getActiveProviderLease(first, "vision.tracking.point/v1"),
	).toBeUndefined();
	expect(
		getActiveProviderLease(second, "vision.tracking.point/v1"),
	).toBeDefined();
	expect(listeners.size).toBe(1);
	await second.dispose();
	expect(listeners.size).toBe(0);
	const reopened = await relay.openSession({
		document: {
			providers: {
				[descriptor.capability]: { providerId: descriptor.providerId },
			},
		} as ProjectDocument,
	});
	expect(getActiveProviderLease(reopened, descriptor.capability)).toBeDefined();
	await reopened.dispose();
	relay.close();
	await host.dispose();
});

test.each([
	false,
	true,
])("fresh catalog opens authored YOLO; failed open awaits cleanup (cleanup fails: %s)", async (cleanupFails) => {
	const { createWorkerTrackingProviderFactories } = await import(
		"../../../web/src/lib/headless/worker-tracking-providers"
	);
	const { ProviderCatalog, createInMemoryEngine } = await import(
		"@rimecut/api/headless/host"
	);
	const factories = createWorkerTrackingProviderFactories();
	const yolo = factories.find(
		(factory) =>
			factory.descriptor.providerId.includes("yolov8n") &&
			factory.descriptor.capability === "compute.tracking.track/v1",
	);
	if (!yolo) throw new Error("Missing real YOLO factory");
	const released: string[] = [];
	let releaseCleanup: (() => void) | undefined;
	const cleanupGate = new Promise<void>((resolve) => {
		releaseCleanup = resolve;
	});
	const providerHost = createWorkerProviderHost(
		factories.map((factory) => ({
			...factory,
			async acquire(context) {
				const lease = await factory.acquire(context);
				return {
					...lease,
					async dispose() {
						if (failOpen) await cleanupGate;
						await lease.dispose();
						released.push(context.sessionId);
						if (failOpen && cleanupFails)
							throw new Error("Worker release failed");
					},
				};
			},
		})),
		"windows",
	);
	let receive: (event: MessageEvent<RelayMessage>) => void = () => {};
	const listeners = new Map<string, (request: WorkerProviderRequest) => void>();
	const pending = new Map<
		string,
		{ resolve: () => void; reject: (error: unknown) => void }
	>();
	const operations: string[] = [];
	let nextId = 0;
	let failOpen = false;
	const catalog = new ProviderCatalog();
	let reference: HeadlessEngine | undefined;
	let currentChannel = "";
	let registered = false;
	const native: HeadlessEngine = {
		apiVersion: "1.0.0",
		listCapabilities: () => [],
		listSessions: () => [],
		async openSession(options) {
			const open = options as typeof options & {
				workerProviders: {
					channel: string;
					descriptors: typeof providerHost.descriptors;
				};
			};
			expect(listeners.has(open.workerProviders.channel)).toBe(true);
			currentChannel = open.workerProviders.channel;
			if (!registered)
				for (const descriptor of open.workerProviders.descriptors) {
					catalog.register({
						descriptor,
						async acquire(context) {
							const leaseId = `lease-${++nextId}`;
							const channel = currentChannel;
							const lifecycle = (
								operation: WorkerProviderRequest["operation"],
							) =>
								new Promise<void>((resolve, reject) => {
									const requestId = String(++nextId);
									pending.set(requestId, { resolve, reject });
									operations.push(`${context.sessionId}:${operation}`);
									const listener = listeners.get(channel);
									if (!listener) throw new Error("Missing provider listener");
									listener({
										requestId,
										sessionId: context.sessionId,
										leaseId,
										descriptor,
										operation,
									});
								});
							await lifecycle("acquire");
							return {
								descriptor,
								implementation: {},
								activate: () => lifecycle("activate"),
								drain: () => lifecycle("drain"),
								deactivate: () => lifecycle("deactivate"),
								dispose: () => lifecycle("dispose"),
							};
						},
					});
				}
			registered = true;
			reference ??= createInMemoryEngine({
				providerCatalog: catalog,
				platform: "windows",
			});
			const session = await reference.openSession(options);
			if (failOpen) throw new Error("native publish failed");
			return session;
		},
	};
	const host = createRelayHost(
		native,
		(message) => receive({ data: message } as MessageEvent<RelayMessage>),
		{
			listen: async (channel, handler) => {
				listeners.set(
					channel,
					handler as (request: WorkerProviderRequest) => void,
				);
				return () => {
					listeners.delete(channel);
				};
			},
			invoke: async (command, args) => {
				expect(command).toBe("headless_complete_worker_provider");
				const completion = pending.get(args?.requestId as string);
				if (!completion) throw new Error("Unknown provider completion");
				pending.delete(args?.requestId as string);
				if (args?.error) completion.reject(args.error);
				else completion.resolve();
				return undefined as never;
			},
		},
	);
	const relay = createTauriRelayEngine(
		{
			postMessage: (request: RelayRequest) => {
				void host.dispatch(request);
			},
			addEventListener: (_: string, listener: typeof receive) => {
				receive = listener;
			},
			start() {},
			close() {},
		},
		[],
		{ providerHost },
	);
	const document: ProjectDocument = {
		projectId: "authored-yolo",
		schemaVersion: 2,
		revision: { counter: 0, hash: "0".repeat(64) },
		metadata: {
			title: "YOLO",
			createdAtMs: 0,
			updatedAtMs: 0,
			host: { platform: "windows", appVersion: "test" },
		},
		providers: {
			[yolo.descriptor.capability]: {
				providerId: yolo.descriptor.providerId,
				capabilityVersion: "v1",
			},
		},
		timeline: {
			durationMicroseconds: 1,
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			sampleRate: 48000,
			channels: 2,
		},
		scenes: [],
	};
	let fallbacks = 0;
	const runtime = createProviderAwareRuntime(
		{ engine: relay, dispose() {} },
		async () => {
			fallbacks++;
			throw new Error("Unexpected whole-runtime fallback for bridged tracking");
		},
	);
	try {
		const authored = await runtime.engine.openSession({ document });
		expect(fallbacks).toBe(0);
		const id = authored.describe().sessionId;
		expect(operations).toEqual([`${id}:acquire`, `${id}:activate`]);
		expect(
			getActiveProviderLease(authored, yolo.descriptor.capability)
				?.implementation,
		).toBeDefined();
		expect(
			authored.describe().providers[yolo.descriptor.capability]?.providerId,
		).toBe(yolo.descriptor.providerId);
		const regular = await runtime.engine.openSession({
			document: { ...document, providers: {} },
		});
		await regular.selectProvider({
			capability: yolo.descriptor.capability,
			selection: {
				providerId: yolo.descriptor.providerId,
				capabilityVersion: "v1",
			},
		});
		expect(
			getActiveProviderLease(regular, yolo.descriptor.capability)
				?.implementation,
		).toBeDefined();
		failOpen = true;
		const releasesBefore = released.length;
		let settled = false;
		const failedOpen = relay.openSession({ document });
		void failedOpen.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const settledBeforeCleanup = settled;
		releaseCleanup?.();
		await expect(failedOpen).rejects.toMatchObject({
			message: cleanupFails
				? "Worker provider open and cleanup failed"
				: "native publish failed",
		});
		expect(settledBeforeCleanup).toBe(false);
		expect(listeners.size).toBe(2);
		expect(
			getActiveProviderLease(authored, yolo.descriptor.capability),
		).toBeDefined();
		expect(
			getActiveProviderLease(regular, yolo.descriptor.capability),
		).toBeDefined();
		expect(pending.size).toBe(0);
		expect(released.length).toBe(releasesBefore + 1);
		failOpen = false;
		await authored.dispose();
		await regular.dispose();
		expect(listeners.size).toBe(0);
	} finally {
		await host.dispose();
		relay.close();
	}
});
