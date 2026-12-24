import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AssetThumbnailPlan } from "@rimecut/api";
import type {
	ProjectDocument,
	ProviderSet,
	SessionDescriptor,
	SessionEvent,
} from "@rimecut/api/headless";
import {
	createWorkerHeadlessEngine,
	type WorkerSurfaceSession,
} from "@/lib/headless/worker-adapter";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import type { MediaAsset } from "@/lib/media/types";
import { thumbnailStripCache } from "../service";
import {
	bindThumbnailWorkerSession,
	streamAssetThumbnails,
} from "../worker-client";
import {
	preservesThumbnailAtlasForCapability,
	preservesThumbnailAtlasForProviderCommand,
	type ThumbnailWorkerEvent,
	type ThumbnailWorkerRequest,
} from "../worker-protocol";

const originalCanvas = Object.getOwnPropertyDescriptor(
	globalThis,
	"OffscreenCanvas",
);
const originalRaf = globalThis.requestAnimationFrame;
const originalCaf = globalThis.cancelAnimationFrame;
const originalPrepareNativeSource = mediaInputSourceAdapter.prepareNativeSource;

let nextRaf = 0;
const rafs = new Map<number, FrameRequestCallback>();
const canvases: TestCanvas[] = [];

class TestCanvas {
	private w: number;
	private h: number;
	readonly draws: number[] = [];
	constructor(width: number, height: number) {
		this.w = width;
		this.h = height;
		canvases.push(this);
	}
	get width() {
		return this.w;
	}
	set width(value: number) {
		this.w = value;
	}
	get height() {
		return this.h;
	}
	set height(value: number) {
		this.h = value;
	}
	getContext() {
		return {
			drawImage: (_bitmap: unknown, dx: number) => {
				this.draws.push(dx);
			},
		};
	}
}

const baseDocument: ProjectDocument = {
	schemaVersion: 2,
	projectId: "decode-switch-thumb-test",
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "Decode Switch",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "windows", appVersion: "0.5.0" },
	},
	timeline: {
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		durationMicroseconds: 10_000_000,
		sampleRate: 48_000,
		channels: 2,
	},
	renderSettings: {
		width: 1920,
		height: 1080,
		background: { kind: "color", color: "#000000" },
	},
	currentSceneId: "main",
	scenes: [],
	media: [],
	providers: {},
	providerConfig: {},
};

const samplePlan: AssetThumbnailPlan = {
	frameCount: 3,
	frameWidthPx: 171,
	frameAspectRatio: 16 / 9,
	sourceDurationSec: 10,
};

function makeAsset(id: string): MediaAsset {
	const file = new File([id], `${id}.mp4`, {
		type: "video/mp4",
		lastModified: 1,
	});
	return {
		id,
		name: file.name,
		type: "video",
		source: { kind: "file", file },
		size: file.size,
		lastModified: file.lastModified,
		duration: 10,
	};
}

function makeFrame(frameIndex: number): ThumbnailWorkerEvent {
	return {
		type: "frame",
		frameIndex,
		bitmap: {
			width: 171,
			height: 96,
			close() {},
		},
	};
}

function flushFrames() {
	const callbacks = [...rafs.values()];
	rafs.clear();
	for (const callback of callbacks) callback(performance.now());
}

async function drainMicrotasks(turns = 24) {
	for (let i = 0; i < turns; i++) await Promise.resolve();
}

interface FakeThumbnailJob {
	readonly jobId: string;
	readonly request: ThumbnailWorkerRequest;
	readonly events: ThumbnailWorkerEvent[];
	waiter: ((event: ThumbnailWorkerEvent) => void) | null;
	rejectWaiter: ((error: unknown) => void) | null;
	cancelled: boolean;
}

async function createMockWorkerSession(initialProviders: ProviderSet) {
	let onmessage: ((event: MessageEvent) => void) | null = null;
	let providers: ProviderSet = { ...initialProviders };
	let revisionCounter = 0;
	let nextJobNumber = 1;
	const jobs = new Map<string, FakeThumbnailJob>();
	const startedJobs: FakeThumbnailJob[] = [];
	const methods: string[] = [];

	const descriptor = (): SessionDescriptor => ({
		sessionId: "session-1",
		state: "ready",
		projectId: baseDocument.projectId,
		revision: {
			counter: revisionCounter,
			hash: String(revisionCounter).repeat(64).slice(0, 64),
		},
		providers: { ...providers },
	});

	const dispatch = (data: unknown) => {
		onmessage?.({ data } as MessageEvent);
	};

	const respondOk = (id: number, value: unknown) => {
		queueMicrotask(() => dispatch({ kind: "response", id, ok: true, value }));
	};

	const respondErr = (id: number, error: unknown) => {
		queueMicrotask(() => dispatch({ kind: "response", id, ok: false, error }));
	};

	const emitEvent = (event: SessionEvent) => {
		dispatch({ kind: "event", sessionId: "session-1", event });
	};

	const worker = {
		get onmessage() {
			return onmessage;
		},
		set onmessage(value: ((event: MessageEvent) => void) | null) {
			onmessage = value;
		},
		onerror: null as Worker["onerror"],
		onmessageerror: null as Worker["onmessageerror"],
		postMessage(message: {
			id: number;
			method: string;
			payload?: Record<string, unknown>;
		}) {
			methods.push(message.method);
			switch (message.method) {
				case "listCapabilities":
					respondOk(message.id, []);
					return;
				case "openSession":
				case "describe":
					respondOk(message.id, descriptor());
					return;
				case "attachSurface":
				case "detachSurface":
				case "thumbnailIdle":
				case "thumbnailIdleRelease":
				case "dispose":
					respondOk(message.id, undefined);
					return;
				case "thumbnailStart": {
					const jobId = `job-${nextJobNumber++}`;
					const job: FakeThumbnailJob = {
						jobId,
						request: message.payload?.request as ThumbnailWorkerRequest,
						events: [],
						waiter: null,
						rejectWaiter: null,
						cancelled: false,
					};
					jobs.set(jobId, job);
					startedJobs.push(job);
					respondOk(message.id, jobId);
					return;
				}
				case "thumbnailNext": {
					const jobId = String(message.payload?.jobId);
					const job = jobs.get(jobId);
					if (!job || job.cancelled) {
						respondErr(
							message.id,
							new DOMException("Thumbnail cancelled", "AbortError"),
						);
						return;
					}
					const next = job.events.shift();
					if (next) {
						respondOk(message.id, next);
					} else {
						job.waiter = (event) => respondOk(message.id, event);
						job.rejectWaiter = (error) => respondErr(message.id, error);
					}
					return;
				}
				case "thumbnailCancel": {
					const jobId = String(message.payload?.jobId);
					const job = jobs.get(jobId);
					if (job) {
						job.cancelled = true;
						const reject = job.rejectWaiter;
						job.waiter = null;
						job.rejectWaiter = null;
						reject?.(new DOMException("Thumbnail cancelled", "AbortError"));
					}
					respondOk(message.id, undefined);
					return;
				}
				case "apply": {
					const command = message.payload?.command as {
						kind: string;
						commandId: string;
						payload: Record<string, unknown>;
					};
					const previous = { ...providers };
					if (command.kind === "project.set-providers") {
						providers = {
							...providers,
							...(command.payload.providers as ProviderSet),
						};
					} else if (command.kind === "project.set-provider") {
						const capability = String(command.payload.capability);
						providers = {
							...providers,
							[capability]: {
								providerId: String(command.payload.providerId),
								capabilityVersion: "v1",
							},
						};
					} else if (command.kind === "project.clear-provider") {
						const capability = String(command.payload.capability);
						const next = { ...providers };
						delete next[capability];
						providers = next;
					}
					revisionCounter++;
					queueMicrotask(() => {
						for (const [capability, selection] of Object.entries(providers)) {
							if (previous[capability]?.providerId !== selection.providerId) {
								emitEvent({
									type: "provider-changed",
									capability,
									providerId: selection.providerId,
								});
							}
						}
						dispatch({
							kind: "response",
							id: message.id,
							ok: true,
							value: {
								status: "applied",
								commandId: command.commandId,
								nextRevision: descriptor().revision,
								patch: { ops: [] },
								document: { ...baseDocument, providers },
							},
						});
					});
					return;
				}
				case "selectProvider": {
					const request = message.payload?.request as {
						capability: string;
						selection: { providerId: string; capabilityVersion: "v1" };
					};
					providers = { ...providers, [request.capability]: request.selection };
					revisionCounter++;
					queueMicrotask(() => {
						emitEvent({
							type: "provider-changed",
							capability: request.capability,
							providerId: request.selection.providerId,
						});
						dispatch({
							kind: "response",
							id: message.id,
							ok: true,
							value: {
								status: "applied",
								commandId: `select-${revisionCounter}`,
								nextRevision: descriptor().revision,
								patch: { ops: [] },
								document: { ...baseDocument, providers },
							},
						});
					});
					return;
				}
			}
		},
	} as unknown as Worker;

	const engine = await createWorkerHeadlessEngine(worker);
	const session = (await engine.openSession({
		document: baseDocument,
	})) as WorkerSurfaceSession;

	const sendToJob = (job: FakeThumbnailJob, event: ThumbnailWorkerEvent) => {
		if (job.waiter) {
			const resolve = job.waiter;
			job.waiter = null;
			job.rejectWaiter = null;
			resolve(event);
		} else {
			job.events.push(event);
		}
	};

	return { session, startedJobs, methods, sendToJob, emitEvent };
}

beforeEach(() => {
	canvases.length = 0;
	rafs.clear();
	Object.defineProperty(globalThis, "OffscreenCanvas", {
		configurable: true,
		value: TestCanvas,
	});
	globalThis.requestAnimationFrame = (callback) => {
		const id = ++nextRaf;
		rafs.set(id, callback);
		return id;
	};
	globalThis.cancelAnimationFrame = (id) => {
		rafs.delete(id);
	};
});

afterEach(() => {
	bindThumbnailWorkerSession(null);
	thumbnailStripCache.clearAll();
	mediaInputSourceAdapter.prepareNativeSource = originalPrepareNativeSource;
	if (originalCanvas)
		Object.defineProperty(globalThis, "OffscreenCanvas", originalCanvas);
	else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
	globalThis.requestAnimationFrame = originalRaf;
	globalThis.cancelAnimationFrame = originalCaf;
	rafs.clear();
});

describe("decode-backend thumbnail preservation policy", () => {
	test("preserves atlases only for decode and GPU runtime capabilities", () => {
		expect(preservesThumbnailAtlasForCapability("runtime.media.codec/v1")).toBe(
			true,
		);
		expect(preservesThumbnailAtlasForCapability("runtime.gpu.device/v1")).toBe(
			true,
		);
		expect(preservesThumbnailAtlasForCapability("compute.gyro.fusion/v1")).toBe(
			false,
		);
		expect(
			preservesThumbnailAtlasForCapability("compute.panorama.stitch/v1"),
		).toBe(false);

		expect(
			preservesThumbnailAtlasForProviderCommand({
				kind: "project.set-providers",
				payload: {
					providers: {
						"runtime.media.codec/v1": {
							providerId: "org.rimecut.web-codec",
							capabilityVersion: "v1",
						},
						"runtime.gpu.device/v1": {
							providerId: "org.rimecut.web-gpu",
							capabilityVersion: "v1",
						},
					},
				},
			}),
		).toBe(true);
		expect(
			preservesThumbnailAtlasForProviderCommand({
				kind: "project.set-providers",
				payload: {
					providers: {
						"runtime.media.codec/v1": {
							providerId: "org.rimecut.web-codec",
							capabilityVersion: "v1",
						},
						"compute.gyro.fusion/v1": {
							providerId: "org.rimecut.gyro-default",
							capabilityVersion: "v1",
						},
					},
				},
			}),
		).toBe(false);
		expect(
			preservesThumbnailAtlasForProviderCommand({
				kind: "project.set-providers",
				payload: { providers: {} },
			}),
		).toBe(false);
		expect(
			preservesThumbnailAtlasForProviderCommand({
				kind: "project.set-provider",
				payload: { capability: "runtime.media.codec/v1" },
			}),
		).toBe(true);
		expect(
			preservesThumbnailAtlasForProviderCommand({
				kind: "project.clear-provider",
				payload: { capability: "compute.gyro.fusion/v1" },
			}),
		).toBe(false);
	});
});

describe("thumbnail cache across native/web decode switches", () => {
	test("switching decode native <-> web keeps completed timeline atlases without releasing, rebuilding, or notifying", async () => {
		const stageCalls: string[] = [];
		mediaInputSourceAdapter.prepareNativeSource = async (file) => {
			stageCalls.push(file.name);
			return {
				source: { kind: "native-path", path: `staged/${file.name}` },
				release: async () => {},
			};
		};
		const { session, startedJobs, sendToJob } = await createMockWorkerSession({
			"runtime.media.codec/v1": {
				providerId: "org.rimecut.native-windows",
				capabilityVersion: "v1",
			},
			"runtime.gpu.device/v1": {
				providerId: "org.rimecut.native-windows",
				capabilityVersion: "v1",
			},
		});
		bindThumbnailWorkerSession(session);

		const visibleAsset = makeAsset("visible-clip");
		const offscreenAsset = makeAsset("offscreen-clip");
		const releaseVisible = thumbnailStripCache.retain({ asset: visibleAsset });
		const releaseOffscreen = thumbnailStripCache.retain({
			asset: offscreenAsset,
		});
		await drainMicrotasks();
		expect(startedJobs).toHaveLength(2);
		for (const job of startedJobs) {
			sendToJob(job, { type: "plan", plan: samplePlan });
			sendToJob(job, makeFrame(0));
			sendToJob(job, makeFrame(1));
			sendToJob(job, makeFrame(2));
			sendToJob(job, { type: "complete" });
		}
		await drainMicrotasks();
		flushFrames();
		releaseOffscreen();

		const visibleSnapshot = thumbnailStripCache.peek({
			mediaId: visibleAsset.id,
		});
		const offscreenSnapshot = thumbnailStripCache.peek({
			mediaId: offscreenAsset.id,
		});
		expect(visibleSnapshot?.complete).toBe(true);
		expect(offscreenSnapshot?.complete).toBe(true);
		expect(canvases).toHaveLength(2);

		let visibleNotifications = 0;
		const unsubscribeVisible = thumbnailStripCache.subscribeMediaId({
			mediaId: visibleAsset.id,
			listener: () => {
				visibleNotifications++;
			},
		});

		// Switch Native -> Web (providers + preview surface detach/attach)
		await session.apply({
			kind: "project.set-providers",
			commandId: "to-web",
			expectedRevision: 0,
			payload: {
				providers: {
					"runtime.media.codec/v1": {
						providerId: "org.rimecut.web-codec",
						capabilityVersion: "v1",
					},
					"runtime.gpu.device/v1": {
						providerId: "org.rimecut.web-gpu",
						capabilityVersion: "v1",
					},
				},
			},
		});
		await session.detachSurface("preview");
		await session.attachSurface({
			surfaceId: "preview",
			kind: "offscreen-canvas",
			width: 1280,
			height: 720,
			version: 1,
		});
		await drainMicrotasks();
		flushFrames();

		expect(thumbnailStripCache.peek({ mediaId: visibleAsset.id })).toBe(
			visibleSnapshot,
		);
		expect(thumbnailStripCache.peek({ mediaId: offscreenAsset.id })).toBe(
			offscreenSnapshot,
		);
		expect(visibleNotifications).toBe(0);
		expect(startedJobs).toHaveLength(2);
		expect(canvases).toHaveLength(2);
		expect(canvases.every((canvas) => canvas.width > 0)).toBe(true);

		// Switch Web -> Native (providers + preview surface detach)
		await session.apply({
			kind: "project.set-providers",
			commandId: "to-native",
			expectedRevision: 1,
			payload: {
				providers: {
					"runtime.media.codec/v1": {
						providerId: "org.rimecut.native-windows",
						capabilityVersion: "v1",
					},
					"runtime.gpu.device/v1": {
						providerId: "org.rimecut.native-windows",
						capabilityVersion: "v1",
					},
				},
			},
		});
		await session.detachSurface("preview");
		await drainMicrotasks();
		flushFrames();

		expect(thumbnailStripCache.peek({ mediaId: visibleAsset.id })).toBe(
			visibleSnapshot,
		);
		expect(thumbnailStripCache.peek({ mediaId: offscreenAsset.id })).toBe(
			offscreenSnapshot,
		);
		expect(visibleNotifications).toBe(0);
		expect(startedJobs).toHaveLength(2);
		expect(stageCalls).toEqual(["visible-clip.mp4", "offscreen-clip.mp4"]);

		// Scrolling back to the off-screen clip reuses its cached atlas immediately.
		const releaseOffscreenAgain = thumbnailStripCache.retain({
			asset: offscreenAsset,
		});
		await drainMicrotasks();
		expect(startedJobs).toHaveLength(2);

		// Switching a non-decode provider still invalidates and rebuilds cached atlases.
		await session.selectProvider({
			capability: "compute.gyro.fusion/v1",
			selection: {
				providerId: "org.rimecut.gyro-default",
				capabilityVersion: "v1",
			},
		});
		await drainMicrotasks();
		flushFrames();
		expect(visibleNotifications).toBeGreaterThan(0);
		expect(canvases[0].width).toBe(0);
		expect(canvases[1].width).toBe(0);
		expect(startedJobs.length).toBeGreaterThan(2);

		releaseVisible();
		releaseOffscreenAgain();
		unsubscribeVisible();
	});

	test("partially sampled strips retain drawn cells and stage native files only after switching web -> native settles", async () => {
		const stageCalls: string[] = [];
		mediaInputSourceAdapter.prepareNativeSource = async (file) => {
			stageCalls.push(file.name);
			return {
				source: { kind: "native-path", path: `staged/${file.name}` },
				release: async () => {},
			};
		};
		const { session, startedJobs, sendToJob } = await createMockWorkerSession({
			"runtime.media.codec/v1": {
				providerId: "org.rimecut.web-codec",
				capabilityVersion: "v1",
			},
			"runtime.gpu.device/v1": {
				providerId: "org.rimecut.web-gpu",
				capabilityVersion: "v1",
			},
		});
		bindThumbnailWorkerSession(session);

		const asset = makeAsset("partial-clip");
		const release = thumbnailStripCache.retain({ asset });
		await drainMicrotasks();
		expect(startedJobs).toHaveLength(1);
		expect(stageCalls).toEqual([]);
		sendToJob(startedJobs[0], { type: "plan", plan: samplePlan });
		sendToJob(startedJobs[0], makeFrame(0));
		await drainMicrotasks();
		const atlasBefore = thumbnailStripCache.peek({ mediaId: asset.id })?.atlas;
		expect(atlasBefore).toBeTruthy();
		expect(
			thumbnailStripCache.peek({ mediaId: asset.id })?.sampledMask,
		).toEqual([true, false, false]);

		// Switch Web -> Native mid-stream.
		await session.apply({
			kind: "project.set-providers",
			commandId: "partial-to-native",
			expectedRevision: 0,
			payload: {
				providers: {
					"runtime.media.codec/v1": {
						providerId: "org.rimecut.native-windows",
						capabilityVersion: "v1",
					},
					"runtime.gpu.device/v1": {
						providerId: "org.rimecut.native-windows",
						capabilityVersion: "v1",
					},
				},
			},
		});
		await drainMicrotasks();

		expect(startedJobs[0].cancelled).toBe(true);
		expect(thumbnailStripCache.peek({ mediaId: asset.id })?.atlas).toBe(
			atlasBefore,
		);
		expect(canvases).toHaveLength(1);
		expect(canvases[0].width).toBeGreaterThan(0);

		const resumed = startedJobs.at(-1);
		if (!resumed || resumed === startedJobs[0])
			throw new Error("Expected resumed thumbnail stream after decode switch");
		expect(resumed.request.resume).toEqual({
			plan: samplePlan,
			missing: [1, 2],
		});
		expect(resumed.request.nativeSource).toEqual({
			kind: "native-path",
			path: "staged/partial-clip.mp4",
		});
		expect(stageCalls).toEqual(["partial-clip.mp4"]);

		sendToJob(resumed, { type: "plan", plan: samplePlan });
		sendToJob(resumed, makeFrame(1));
		sendToJob(resumed, makeFrame(2));
		sendToJob(resumed, { type: "complete" });
		await drainMicrotasks();
		expect(thumbnailStripCache.peek({ mediaId: asset.id })).toMatchObject({
			atlas: atlasBefore,
			complete: true,
			sampledMask: [true, true, true],
		});
		release();
	});

	test("streamAssetThumbnails waits for an in-flight decode switch before deciding native host staging", async () => {
		const stageCalls: string[] = [];
		mediaInputSourceAdapter.prepareNativeSource = async (file) => {
			stageCalls.push(file.name);
			return {
				source: { kind: "native-path", path: `staged/${file.name}` },
				release: async () => {},
			};
		};
		const { session, startedJobs, sendToJob } = await createMockWorkerSession({
			"runtime.media.codec/v1": {
				providerId: "org.rimecut.native-windows",
				capabilityVersion: "v1",
			},
			"runtime.gpu.device/v1": {
				providerId: "org.rimecut.native-windows",
				capabilityVersion: "v1",
			},
		});
		bindThumbnailWorkerSession(session);

		const switchPromise = session.apply({
			kind: "project.set-providers",
			commandId: "poster-to-web",
			expectedRevision: 0,
			payload: {
				providers: {
					"runtime.media.codec/v1": {
						providerId: "org.rimecut.web-codec",
						capabilityVersion: "v1",
					},
					"runtime.gpu.device/v1": {
						providerId: "org.rimecut.web-gpu",
						capabilityVersion: "v1",
					},
				},
			},
		});

		const asset = makeAsset("poster-clip");
		const controller = new AbortController();
		const iterator = streamAssetThumbnails({
			asset,
			targetFrameCount: 1,
			frameHeight: 96,
			signal: controller.signal,
		})[Symbol.asyncIterator]();
		const firstEvent = iterator.next();

		await switchPromise;
		await drainMicrotasks();
		expect(stageCalls).toEqual([]);
		expect(startedJobs).toHaveLength(1);
		expect(startedJobs[0].request.nativeSource).toEqual(asset.source);

		sendToJob(startedJobs[0], { type: "plan", plan: samplePlan });
		expect((await firstEvent).value).toEqual({
			type: "plan",
			plan: samplePlan,
		});
		controller.abort();
		await iterator.return?.();
	});
});
