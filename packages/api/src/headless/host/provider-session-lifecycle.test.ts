import { expect, test } from "bun:test";
import {
	createInMemoryEngine,
	type ExportJob,
	type ExportJobStatus,
	type ExportResult,
	type ProjectDocument,
} from "./index";
import {
	getActiveProviderLease,
	ProviderCatalog,
	type ProviderDefinitionDescriptor,
	type RuntimeProviderFactory,
} from "./index";

const capability = "compute.test.session/v1";
const providerId = "org.rimecut.test-session-provider";
const descriptor: ProviderDefinitionDescriptor = {
	providerId,
	capability,
	capabilityVersion: "v1",
	priority: "fallback",
	platforms: ["web"],
};

const document: ProjectDocument = {
	projectId: "provider-session",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "provider-session",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "web", appVersion: "0.4.0" },
	},
	providers: {
		[capability]: { providerId, capabilityVersion: "v1" },
	},
	timeline: {
		durationMicroseconds: 1,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48_000,
		channels: 2,
	},
	scenes: [],
};

test("reference engine rejects a locked capability missing from its catalog", async () => {
	const engine = createInMemoryEngine({
		capabilities: [{ capability, providers: [providerId] }],
		providerCatalog: new ProviderCatalog(),
		platform: "web",
	});

	await expect(engine.openSession({ document })).rejects.toThrow(
		`provider capability unavailable: ${capability}`,
	);
	expect(engine.listSessions()).toHaveLength(0);
});

test("reference engine preserves content feature locks without acquiring runtime leases", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register(factoryWithEvents(descriptor, events));
	const featureCapability = "feature.video.stabilization/v1";
	const session = await createInMemoryEngine({
		capabilities: [{ capability, providers: [providerId] }],
		providerCatalog: catalog,
		platform: "web",
	}).openSession({
		document: {
			...document,
			providers: {
				...document.providers,
				[featureCapability]: {
					providerId: "org.rimecut.gyro-stabilizer",
					capabilityVersion: "v1",
				},
			},
		},
	});

	expect(session.describe().providers[featureCapability]?.providerId).toBe(
		"org.rimecut.gyro-stabilizer",
	);
	expect(events).toEqual([`acquire:${providerId}`, `activate:${providerId}`]);
});

test("reference engine acquires its declared public fallback for an unavailable project provider", async () => {
	const events: string[] = [];
	const fallbackProviderId = "org.rimecut.public-fallback";
	const catalog = new ProviderCatalog();
	catalog.register(
		factoryWithEvents(
			{ ...descriptor, providerId: fallbackProviderId },
			events,
		),
	);
	await createInMemoryEngine({
		capabilities: [{ capability, providers: [fallbackProviderId] }],
		providerCatalog: catalog,
		publicFallback: { [capability]: fallbackProviderId },
		platform: "web",
	}).openSession({
		document: {
			...document,
			providers: {
				[capability]: {
					providerId: "org.rimecut.native-unavailable",
					capabilityVersion: "v1",
				},
			},
		},
	});

	expect(events).toEqual([
		`acquire:${fallbackProviderId}`,
		`activate:${fallbackProviderId}`,
	]);
});

function factoryWithEvents(
	item: ProviderDefinitionDescriptor,
	events: string[],
): RuntimeProviderFactory {
	return {
		descriptor: item,
		async acquire() {
			events.push(`acquire:${item.providerId}`);
			return {
				descriptor: item,
				implementation: {},
				async activate() {
					events.push(`activate:${item.providerId}`);
				},
				async drain() {},
				async deactivate() {
					events.push(`deactivate:${item.providerId}`);
				},
				async dispose() {
					events.push(`dispose:${item.providerId}`);
				},
			};
		},
	};
}

test("project provider locks take precedence over user provider preferences", async () => {
	const projectProviderId = "org.rimecut.project-provider";
	const userProviderId = "org.rimecut.user-provider";
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	for (const nextProviderId of [projectProviderId, userProviderId]) {
		catalog.register({
			descriptor: { ...descriptor, providerId: nextProviderId },
			async acquire() {
				events.push(`acquire:${nextProviderId}`);
				return {
					descriptor: { ...descriptor, providerId: nextProviderId },
					implementation: {},
					async activate() {},
					async drain() {},
					async deactivate() {},
					async dispose() {},
				};
			},
		});
	}
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
	});
	const session = await engine.openSession({
		document: {
			...document,
			providers: {
				[capability]: {
					providerId: projectProviderId,
					capabilityVersion: "v1",
				},
			},
		},
		userProviders: {
			[capability]: { providerId: userProviderId, capabilityVersion: "v1" },
		},
	});

	expect(session.describe().providers[capability]?.providerId).toBe(
		projectProviderId,
	);
	expect(events).toEqual([`acquire:${projectProviderId}`]);
});

test("reference engine gives each session an independent provider lease", async () => {
	const events: string[] = [];
	let nextLease = 0;
	const factory: RuntimeProviderFactory = {
		descriptor,
		async acquire({ sessionId }) {
			const leaseId = ++nextLease;
			events.push(`acquire:${sessionId}:${leaseId}`);
			return {
				descriptor,
				implementation: { leaseId },
				async activate() {
					events.push(`activate:${sessionId}:${leaseId}`);
				},
				async drain() {
					events.push(`drain:${sessionId}:${leaseId}`);
				},
				async deactivate() {
					events.push(`deactivate:${sessionId}:${leaseId}`);
				},
				async dispose() {
					events.push(`dispose:${sessionId}:${leaseId}`);
				},
			};
		},
	};
	const catalog = new ProviderCatalog();
	catalog.register(factory);
	let nextSession = 0;
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
		idFactory: () => `session-${++nextSession}`,
	});

	const first = await engine.openSession({ document });
	const second = await engine.openSession({ document });
	await first.dispose();

	expect(second.describe().state).toBe("ready");
	expect(events).toEqual([
		"acquire:session-1:1",
		"activate:session-1:1",
		"acquire:session-2:2",
		"activate:session-2:2",
		"deactivate:session-1:1",
		"dispose:session-1:1",
	]);
});

test("failed provider activation disposes acquired leases and does not publish a session", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register({
		descriptor,
		async acquire() {
			events.push("acquire");
			return {
				descriptor,
				implementation: {},
				async activate() {
					events.push("activate");
					throw new Error("activation failed");
				},
				async drain() {},
				async deactivate() {},
				async dispose() {
					events.push("dispose");
				},
			};
		},
	});
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
	});

	await expect(engine.openSession({ document })).rejects.toMatchObject({
		code: "provider-init-failed",
	});
	expect(engine.listSessions()).toHaveLength(0);
	expect(events).toEqual(["acquire", "activate", "dispose"]);
});

test("failed project provider activation opens the session with the complete public fallback", async () => {
	const events: string[] = [];
	const fallbackProviderId = "org.rimecut.public-fallback";
	const catalog = new ProviderCatalog();
	for (const [nextProviderId, failActivation] of [
		[providerId, true],
		[fallbackProviderId, false],
	] as const) {
		const item = { ...descriptor, providerId: nextProviderId };
		catalog.register({
			descriptor: item,
			async acquire() {
				events.push(`acquire:${nextProviderId}`);
				return {
					descriptor: item,
					implementation: {},
					async activate() {
						events.push(`activate:${nextProviderId}`);
						if (failActivation) throw new Error("activation failed");
					},
					async drain() {},
					async deactivate() {
						events.push(`deactivate:${nextProviderId}`);
					},
					async dispose() {
						events.push(`dispose:${nextProviderId}`);
					},
				};
			},
		});
	}
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		publicFallback: { [capability]: fallbackProviderId },
		platform: "web",
	});

	const session = await engine.openSession({ document });
	expect(session.describe().state).toBe("ready");
	await session.dispose();
	expect(events).toEqual([
		`acquire:${providerId}`,
		`activate:${providerId}`,
		`dispose:${providerId}`,
		`acquire:${fallbackProviderId}`,
		`activate:${fallbackProviderId}`,
		`deactivate:${fallbackProviderId}`,
		`dispose:${fallbackProviderId}`,
	]);
});

test("aborted initialization disposes an acquired provider lease", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register({
		descriptor,
		async acquire() {
			return {
				descriptor,
				implementation: {},
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {
					events.push("dispose");
				},
			};
		},
	});
	const controller = new AbortController();
	controller.abort();
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
	});

	await expect(
		engine.openSession({ document, signal: controller.signal }),
	).rejects.toMatchObject({
		code: "session-cancelled",
	});
	expect(events).toEqual(["dispose"]);
});

test("partial provider activation deactivates completed leases before disposal", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	const firstDescriptor = {
		...descriptor,
		capability: "compute.test.first/v1",
	};
	const secondDescriptor = {
		...descriptor,
		capability: "compute.test.second/v1",
		providerId: "org.rimecut.test-second",
	};
	const make = (item: typeof firstDescriptor, fails: boolean) => ({
		descriptor: item,
		async acquire() {
			return {
				descriptor: item,
				implementation: {},
				async activate() {
					events.push(`activate:${item.capability}`);
					if (fails) throw new Error("activation failed");
				},
				async drain() {},
				async deactivate() {
					events.push(`deactivate:${item.capability}`);
				},
				async dispose() {
					events.push(`dispose:${item.capability}`);
				},
			};
		},
	});
	catalog.register(make(firstDescriptor, false));
	catalog.register(make(secondDescriptor, true));
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
		idFactory: () => "session-partial",
	});
	const partialDocument = {
		...document,
		providers: {
			[firstDescriptor.capability]: {
				providerId: firstDescriptor.providerId,
				capabilityVersion: "v1",
			},
			[secondDescriptor.capability]: {
				providerId: secondDescriptor.providerId,
				capabilityVersion: "v1",
			},
		},
	};

	await expect(
		engine.openSession({ document: partialDocument }),
	).rejects.toMatchObject({
		code: "provider-init-failed",
	});
	expect(events).toEqual([
		"activate:compute.test.first/v1",
		"activate:compute.test.second/v1",
		"deactivate:compute.test.first/v1",
		"dispose:compute.test.first/v1",
		"dispose:compute.test.second/v1",
	]);
});

test("provider switch publishes commit and events before disposing the old lease", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	const make = (nextProviderId: string): RuntimeProviderFactory => {
		const item = { ...descriptor, providerId: nextProviderId };
		return {
			descriptor: item,
			async acquire() {
				events.push(`acquire:${nextProviderId}`);
				return {
					descriptor: item,
					implementation: {},
					async activate() {
						events.push(`activate:${nextProviderId}`);
					},
					async drain() {
						events.push(`drain:${nextProviderId}`);
					},
					async deactivate() {
						events.push(`deactivate:${nextProviderId}`);
					},
					async dispose() {
						events.push(`dispose:${nextProviderId}`);
					},
				};
			},
		};
	};
	catalog.register(make(providerId));
	catalog.register(make("org.rimecut.next-provider"));
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
	});
	const session = await engine.openSession({ document });
	events.length = 0;
	session.subscribe((event) => {
		if (event.type === "project-patched") events.push("event:project-patched");
		if (event.type === "provider-changed")
			events.push("event:provider-changed");
	});

	const result = await session.selectProvider({
		capability,
		selection: {
			providerId: "org.rimecut.next-provider",
			capabilityVersion: "v1",
		},
	});

	expect(result.status).toBe("applied");
	expect(session.describe().revision.counter).toBe(1);
	expect(session.describe().providers[capability]?.providerId).toBe(
		"org.rimecut.next-provider",
	);
	expect(events).toEqual([
		"acquire:org.rimecut.next-provider",
		`drain:${providerId}`,
		`deactivate:${providerId}`,
		"activate:org.rimecut.next-provider",
		"event:project-patched",
		"event:provider-changed",
		`dispose:${providerId}`,
	]);
});

test("failed provider switch reactivates old lease and preserves revision", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	const make = (
		nextProviderId: string,
		fail = false,
	): RuntimeProviderFactory => {
		const item = { ...descriptor, providerId: nextProviderId };
		return {
			descriptor: item,
			async acquire() {
				events.push(`acquire:${nextProviderId}`);
				return {
					descriptor: item,
					implementation: {},
					async activate() {
						events.push(`activate:${nextProviderId}`);
						if (fail) throw new Error("candidate failed");
					},
					async drain() {
						events.push(`drain:${nextProviderId}`);
					},
					async deactivate() {
						events.push(`deactivate:${nextProviderId}`);
					},
					async dispose() {
						events.push(`dispose:${nextProviderId}`);
					},
				};
			},
		};
	};
	catalog.register(make(providerId));
	catalog.register(make("org.rimecut.failed-provider", true));
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
	});
	const session = await engine.openSession({ document });
	events.length = 0;

	const result = await session.selectProvider({
		capability,
		selection: {
			providerId: "org.rimecut.failed-provider",
			capabilityVersion: "v1",
		},
	});

	expect(result.status).toBe("failed");
	expect(session.describe().revision.counter).toBe(0);
	expect(session.describe().providers[capability]?.providerId).toBe(providerId);
	expect(events).toEqual([
		"acquire:org.rimecut.failed-provider",
		`drain:${providerId}`,
		`deactivate:${providerId}`,
		"activate:org.rimecut.failed-provider",
		"drain:org.rimecut.failed-provider",
		"deactivate:org.rimecut.failed-provider",
		"dispose:org.rimecut.failed-provider",
		`activate:${providerId}`,
	]);
});

test("candidate cleanup failure still attempts old activation and returns both structured causes", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	const old = { ...descriptor, providerId };
	const next = { ...descriptor, providerId: "org.rimecut.cleanup-failure" };
	let oldActivations = 0;
	catalog.register({
		descriptor: old,
		async acquire() {
			return {
				descriptor: old,
				implementation: {},
				async activate() {
					if (++oldActivations > 1) {
						events.push("old.activate");
						throw new Error("old recovery failed");
					}
				},
				async drain() {
					events.push("old.drain");
				},
				async deactivate() {},
				async dispose() {},
			};
		},
	});
	catalog.register({
		descriptor: next,
		async acquire() {
			return {
				descriptor: next,
				implementation: {},
				async activate() {
					events.push("candidate.activate");
					throw new Error("candidate failed");
				},
				async drain() {},
				async deactivate() {},
				async dispose() {
					events.push("candidate.dispose");
					throw new Error("candidate cleanup failed");
				},
			};
		},
	});
	const session = await createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
	}).openSession({ document });
	const result = await session.selectProvider({
		capability,
		selection: { providerId: next.providerId, capabilityVersion: "v1" },
	});
	expect(result.status).toBe("failed");
	if (result.status === "failed")
		expect(result.error.detail).toMatchObject({ recoveryFailed: true });
	expect(events).toEqual([
		"old.drain",
		"candidate.activate",
		"candidate.dispose",
		"old.activate",
	]);
	expect(session.describe().state).toBe("disposed");
	await expect(session.snapshot()).rejects.toMatchObject({
		code: "session-disposed",
	});
});

test("old lease disposal failure is fatal but memoizes the committed switch result", async () => {
	const nextId = "org.rimecut.dispose-failure-next";
	const catalog = new ProviderCatalog();
	for (const id of [providerId, nextId]) {
		const item = { ...descriptor, providerId: id };
		catalog.register({
			descriptor: item,
			async acquire() {
				return {
					descriptor: item,
					implementation: {},
					async activate() {},
					async drain() {},
					async deactivate() {},
					async dispose() {
						if (id === providerId) throw new Error("old dispose failed");
					},
				};
			},
		});
	}
	const session = await createInMemoryEngine({
		providerCatalog: catalog,
	}).openSession({ document });
	const command = {
		kind: "project.set-provider" as const,
		commandId: "dispose-failure-switch",
		expectedRevision: 0,
		payload: { capability, providerId: nextId, capabilityVersion: "v1" },
	};
	const result = await session.apply(command);
	expect(result.status).toBe("failed");
	if (result.status === "failed")
		expect(result.error.detail).toMatchObject({ committed: true });
	expect(session.describe()).toMatchObject({
		state: "disposed",
		revision: { counter: 1 },
		providers: { [capability]: { providerId: nextId } },
	});
	expect(await session.apply(command)).toEqual(result);
});

test("provider compatibility uses live descriptors after an active provider is unregistered", async () => {
	const secondCapability = "compute.test.live-remaining/v1";
	const targetNext = "org.rimecut.live-compatible-next";
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	const remaining = {
		...descriptor,
		capability: secondCapability,
		providerId: "org.rimecut.live-remaining",
		compatibility: { generation: "a" },
	};
	const old = { ...descriptor, compatibility: { generation: "a" } };
	const next = {
		...descriptor,
		providerId: targetNext,
		compatibility: { generation: "a" },
	};
	catalog.register(factoryWithEvents(old, events));
	catalog.register(factoryWithEvents(remaining, events));
	catalog.register(factoryWithEvents(next, events));
	const session = await createInMemoryEngine({
		providerCatalog: catalog,
		capabilities: [
			{ capability, providers: [providerId, targetNext] },
			{ capability: secondCapability, providers: [remaining.providerId] },
		],
	}).openSession({
		document: {
			...document,
			providers: {
				[capability]: { providerId, capabilityVersion: "v1" },
				[secondCapability]: {
					providerId: remaining.providerId,
					capabilityVersion: "v1",
				},
			},
		},
	});
	catalog.unregister(secondCapability, remaining.providerId);
	const result = await session.selectProvider({
		capability,
		selection: { providerId: targetNext, capabilityVersion: "v1" },
	});
	expect(result.status).toBe("applied");
	expect(session.describe().providers[capability]?.providerId).toBe(targetNext);
	await session.dispose();
});

test("re-registering an active provider id does not rewrite its live descriptor", async () => {
	const secondCapability = "compute.test.reregister-remaining/v1";
	const targetNext = "org.rimecut.reregister-compatible-next";
	const catalog = new ProviderCatalog();
	const old = { ...descriptor, compatibility: { generation: "a" } };
	const remaining = {
		...descriptor,
		capability: secondCapability,
		providerId: "org.rimecut.reregister-remaining",
		compatibility: { generation: "a" },
	};
	const next = {
		...descriptor,
		providerId: targetNext,
		compatibility: { generation: "a" },
	};
	catalog.register(factoryWithEvents(old, []));
	catalog.register(factoryWithEvents(remaining, []));
	catalog.register(factoryWithEvents(next, []));
	const session = await createInMemoryEngine({
		providerCatalog: catalog,
	}).openSession({
		document: {
			...document,
			providers: {
				[capability]: { providerId, capabilityVersion: "v1" },
				[secondCapability]: {
					providerId: remaining.providerId,
					capabilityVersion: "v1",
				},
			},
		},
	});
	catalog.unregister(secondCapability, remaining.providerId);
	catalog.register(
		factoryWithEvents({ ...remaining, compatibility: { generation: "b" } }, []),
	);
	const result = await session.selectProvider({
		capability,
		selection: { providerId: targetNext, capabilityVersion: "v1" },
	});
	expect(result.status).toBe("applied");
	expect(session.describe().providers[secondCapability]?.providerId).toBe(
		remaining.providerId,
	);
	await session.dispose();
});

test("incompatible candidate is acquired then reclaimed without draining the old live set", async () => {
	const secondCapability = "compute.test.other/v1";
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	const make = (item: ProviderDefinitionDescriptor) => ({
		descriptor: item,
		async acquire() {
			events.push(`acquire:${item.providerId}`);
			return {
				descriptor: item,
				implementation: {},
				async activate() {},
				async drain() {
					events.push(`drain:${item.providerId}`);
				},
				async deactivate() {
					events.push(`deactivate:${item.providerId}`);
				},
				async dispose() {
					events.push(`dispose:${item.providerId}`);
				},
			};
		},
	});
	const old = { ...descriptor, compatibility: { generation: "a" } };
	const remaining = {
		...descriptor,
		capability: secondCapability,
		providerId: "org.rimecut.remaining",
		compatibility: { generation: "a" },
	};
	const candidate = {
		...descriptor,
		providerId: "org.rimecut.incompatible",
		compatibility: { generation: "b" },
	};
	catalog.register(make(old));
	catalog.register(make(remaining));
	catalog.register(make(candidate));
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		capabilities: [
			{ capability, providers: [providerId, candidate.providerId] },
			{ capability: secondCapability, providers: [remaining.providerId] },
		],
		platform: "web",
	});
	const session = await engine.openSession({
		document: {
			...document,
			providers: {
				[capability]: { providerId, capabilityVersion: "v1" },
				[secondCapability]: {
					providerId: remaining.providerId,
					capabilityVersion: "v1",
				},
			},
		},
	});
	events.length = 0;
	const result = await session.selectProvider({
		capability,
		selection: { providerId: candidate.providerId, capabilityVersion: "v1" },
	});
	expect(result.status).toBe("failed");
	expect(events).toEqual([
		`acquire:${candidate.providerId}`,
		`dispose:${candidate.providerId}`,
	]);
	expect(session.describe().providers[capability]?.providerId).toBe(providerId);
	await session.dispose();
});

test("an in-flight injected render blocks provider switching until the frame drains", async () => {
	let release!: () => void;
	const renderStarted = Promise.resolve();
	const renderGate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	for (const nextProviderId of [providerId, "org.rimecut.render-next"]) {
		const item = { ...descriptor, providerId: nextProviderId };
		catalog.register({
			descriptor: item,
			async acquire() {
				return {
					descriptor: item,
					implementation: {},
					async activate() {
						events.push(`activate:${nextProviderId}`);
					},
					async drain() {
						events.push(`drain:${nextProviderId}`);
					},
					async deactivate() {},
					async dispose() {},
				};
			},
		});
	}
	const session = await createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
		renderExecutor: async () => {
			await renderStarted;
			await renderGate;
		},
	}).openSession({ document });
	await session.attachSurface({
		surfaceId: "surface",
		kind: "headless-texture",
		width: 1,
		height: 1,
		version: 1,
	});
	const render = session.render({
		sessionId: session.describe().sessionId,
		surfaceId: "surface",
		sceneId: document.projectId,
		timeMicroseconds: 0,
		width: 1,
		height: 1,
		sources: [],
	});
	await Promise.resolve();
	const switching = session.selectProvider({
		capability,
		selection: {
			providerId: "org.rimecut.render-next",
			capabilityVersion: "v1",
		},
	});
	await Promise.resolve();
	expect(events).not.toContain("drain:" + providerId);
	release();
	await render;
	await switching;
	expect(events).toContain("drain:" + providerId);
	await session.dispose();
});

test("provider-changed observes committed identity while old lease is still live", async () => {
	const observations: string[] = [];
	const catalog = new ProviderCatalog();
	const nextProviderId = "org.rimecut.event-next";
	for (const id of [providerId, nextProviderId]) {
		const item = { ...descriptor, providerId: id };
		catalog.register({
			descriptor: item,
			async acquire() {
				return {
					descriptor: item,
					implementation: {},
					async activate() {},
					async drain() {},
					async deactivate() {},
					async dispose() {
						observations.push(`dispose:${id}`);
					},
				};
			},
		});
	}
	const session = await createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
	}).openSession({ document });
	session.subscribe((event) => {
		if (event.type === "provider-changed")
			observations.push(
				`event:${session.describe().providers[capability]?.providerId}:old-disposed=${observations.includes(`dispose:${providerId}`)}`,
			);
	});
	await session.selectProvider({
		capability,
		selection: { providerId: nextProviderId, capabilityVersion: "v1" },
	});
	expect(observations).toEqual([
		`event:${nextProviderId}:old-disposed=false`,
		`dispose:${providerId}`,
	]);
	await session.dispose();
});

test("host lease accessor follows provider swaps and disappears on disposal", async () => {
	const implementations = new Map([
		[providerId, { name: "initial" }],
		["org.rimecut.next-provider", { name: "next" }],
	]);
	const catalog = new ProviderCatalog();
	for (const [nextProviderId, implementation] of implementations) {
		const item = { ...descriptor, providerId: nextProviderId };
		catalog.register({
			descriptor: item,
			async acquire() {
				return {
					descriptor: item,
					implementation,
					async activate() {},
					async drain() {},
					async deactivate() {},
					async dispose() {},
				};
			},
		});
	}
	const session = await createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
	}).openSession({ document });

	expect(getActiveProviderLease(session, capability)?.implementation).toBe(
		implementations.get(providerId),
	);
	await session.selectProvider({
		capability,
		selection: {
			providerId: "org.rimecut.next-provider",
			capabilityVersion: "v1",
		},
	});
	expect(getActiveProviderLease(session, capability)?.implementation).toBe(
		implementations.get("org.rimecut.next-provider"),
	);
	await session.dispose();
	expect(getActiveProviderLease(session, capability)).toBeUndefined();
});

test("zero-plugin session acquires and reports the configured public baseline", async () => {
	const events: string[] = [];
	const codecCapability = "runtime.media.codec/v1";
	const gpuCapability = "runtime.gpu.device/v1";
	const codecProviderId = "org.rimecut.web-codec";
	const gpuProviderId = "org.rimecut.web-gpu";
	const implementations = new Map<string, unknown>();
	const catalog = new ProviderCatalog();
	const register = (nextCapability: string, nextProviderId: string) => {
		const item = {
			...descriptor,
			capability: nextCapability,
			providerId: nextProviderId,
		};
		const implementation = { capability: nextCapability, nextProviderId };
		implementations.set(nextCapability, implementation);
		catalog.register({
			descriptor: item,
			async acquire() {
				events.push(`acquire:${nextProviderId}`);
				return {
					descriptor: item,
					implementation,
					async activate() {
						events.push(`activate:${nextProviderId}`);
					},
					async drain() {
						events.push(`drain:${nextProviderId}`);
					},
					async deactivate() {
						events.push(`deactivate:${nextProviderId}`);
					},
					async dispose() {
						events.push(`dispose:${nextProviderId}`);
					},
				};
			},
		});
	};
	register(codecCapability, codecProviderId);
	register(gpuCapability, gpuProviderId);
	let exportedProviderSet: Readonly<Record<string, unknown>> | undefined;
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		publicFallback: {
			[codecCapability]: codecProviderId,
			[gpuCapability]: gpuProviderId,
		},
		platform: "web",
		exportJobFactory: ({ providerSet }) => {
			exportedProviderSet = providerSet;
			throw new Error("export host reached");
		},
	});
	const session = await engine.openSession({
		document: { ...document, providers: {} },
	});
	const expected = {
		[codecCapability]: {
			providerId: codecProviderId,
			capabilityVersion: "v1",
		},
		[gpuCapability]: {
			providerId: gpuProviderId,
			capabilityVersion: "v1",
		},
	};

	expect(session.describe().providers).toEqual(expected);
	expect(session.describe().providerResolution).toEqual({
		kind: "resolved",
		providers: {
			[codecCapability]: codecProviderId,
			[gpuCapability]: gpuProviderId,
		},
	});
	// The baseline is resolved, not authored: the snapshot keeps the document
	// intent (empty) while execution reports the live identities.
	expect((await session.snapshot()).providers).toEqual({});
	expect(getActiveProviderLease(session, codecCapability)?.implementation).toBe(
		implementations.get(codecCapability),
	);
	expect(getActiveProviderLease(session, gpuCapability)?.implementation).toBe(
		implementations.get(gpuCapability),
	);
	const job = session.export({
		sessionId: session.describe().sessionId,
		jobId: "zero-plugin-export",
		sceneId: "provider-session",
		destination: {
			mediaId: "out-zero-plugin",
			kind: "native-path",
			locator: "/tmp/out.mp4",
		},
		startMicroseconds: 0,
		endMicroseconds: 1,
	});
	expect(exportedProviderSet).toEqual(expected);
	expect((await job.result()).status).toBe("failed");

	await session.dispose();
	for (const nextProviderId of [codecProviderId, gpuProviderId]) {
		expect(
			events.filter((event) => event === `acquire:${nextProviderId}`),
		).toHaveLength(1);
		expect(
			events.filter((event) => event === `activate:${nextProviderId}`),
		).toHaveLength(1);
		expect(
			events.filter((event) => event === `deactivate:${nextProviderId}`),
		).toHaveLength(1);
		expect(
			events.filter((event) => event === `dispose:${nextProviderId}`),
		).toHaveLength(1);
	}
});

test("zero-plugin session without a configured public fallback keeps the empty baseline", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register(factoryWithEvents(descriptor, events));
	const session = await createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
	}).openSession({ document: { ...document, providers: {} } });

	expect(session.describe().providers).toEqual({});
	await session.dispose();
	expect(events).toEqual([]);
});

test("zero-plugin baseline rejects an incompatible provider set instead of activating a partial mix", async () => {
	const firstCapability = "runtime.media.codec/v1";
	const secondCapability = "runtime.gpu.device/v1";
	const catalog = new ProviderCatalog();
	catalog.register({
		descriptor: {
			...descriptor,
			capability: firstCapability,
			compatibility: { device: "webgpu" },
		},
		async acquire() {
			throw new Error("incompatible provider must not be acquired");
		},
	});
	catalog.register({
		descriptor: {
			...descriptor,
			capability: secondCapability,
			providerId: "org.rimecut.incompatible",
			compatibility: { device: "native" },
		},
		async acquire() {
			throw new Error("incompatible provider must not be acquired");
		},
	});
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		publicFallback: {
			[firstCapability]: providerId,
			[secondCapability]: "org.rimecut.incompatible",
		},
		platform: "web",
	});

	await expect(
		engine.openSession({ document: { ...document, providers: {} } }),
	).rejects.toThrow("provider compatibility mismatch: device");
	expect(engine.listSessions()).toHaveLength(0);
});

test("failed baseline activation falls back as a complete set and reports the actual identities", async () => {
	const events: string[] = [];
	const firstCapability = "compute.test.baseline-first/v1";
	const secondCapability = "compute.test.baseline-second/v1";
	const primaryIds = new Map([
		[firstCapability, "org.rimecut.baseline-primary"],
		[secondCapability, "org.rimecut.baseline-secondary"],
	]);
	const fallbackIds = new Map([
		[firstCapability, "org.rimecut.baseline-public-first"],
		[secondCapability, "org.rimecut.baseline-public-second"],
	]);
	const catalog = new ProviderCatalog();
	const register = (
		nextCapability: string,
		nextProviderId: string,
		failActivation: boolean,
	) => {
		const item = {
			...descriptor,
			capability: nextCapability,
			providerId: nextProviderId,
		};
		catalog.register({
			descriptor: item,
			async acquire() {
				events.push(`acquire:${nextProviderId}`);
				return {
					descriptor: item,
					implementation: { nextProviderId },
					async activate() {
						events.push(`activate:${nextProviderId}`);
						if (failActivation) throw new Error("activation failed");
					},
					async drain() {
						events.push(`drain:${nextProviderId}`);
					},
					async deactivate() {
						events.push(`deactivate:${nextProviderId}`);
					},
					async dispose() {
						events.push(`dispose:${nextProviderId}`);
					},
				};
			},
		});
	};
	for (const [nextCapability, primaryId] of primaryIds) {
		register(nextCapability, primaryId, nextCapability === firstCapability);
		register(nextCapability, fallbackIds.get(nextCapability) ?? "", false);
	}
	let exportedProviderSet: Readonly<Record<string, unknown>> | undefined;
	const engine = createInMemoryEngine({
		capabilities: [...primaryIds.keys()].map((nextCapability) => ({
			capability: nextCapability,
			providers: [
				primaryIds.get(nextCapability) ?? "",
				fallbackIds.get(nextCapability) ?? "",
			],
		})),
		providerCatalog: catalog,
		publicFallback: Object.fromEntries(fallbackIds),
		platform: "web",
		exportJobFactory: ({ providerSet }) => {
			exportedProviderSet = providerSet;
			throw new Error("export host reached");
		},
	});
	const session = await engine.openSession({
		document: {
			...document,
			providers: {
				[firstCapability]: {
					providerId: primaryIds.get(firstCapability) ?? "",
					capabilityVersion: "v1",
					config: { mode: "preferred" },
					retainedUnknown: "first",
				},
				[secondCapability]: {
					providerId: primaryIds.get(secondCapability) ?? "",
					capabilityVersion: "v1",
					retainedUnknown: "second",
				},
			},
		},
	});
	const authored = {
		[firstCapability]: {
			providerId: primaryIds.get(firstCapability) ?? "",
			capabilityVersion: "v1",
			config: { mode: "preferred" },
			retainedUnknown: "first",
		},
		[secondCapability]: {
			providerId: primaryIds.get(secondCapability) ?? "",
			capabilityVersion: "v1",
			retainedUnknown: "second",
		},
	};
	const live = {
		[firstCapability]: {
			providerId: fallbackIds.get(firstCapability) ?? "",
			capabilityVersion: "v1",
		},
		[secondCapability]: {
			providerId: fallbackIds.get(secondCapability) ?? "",
			capabilityVersion: "v1",
		},
	};

	// The whole set fell back: execution reports the fallback identities and
	// never receives the primary providers' opaque config/extension fields.
	expect(session.describe().providers).toEqual(live);
	expect(session.describe().providerResolution).toEqual({
		kind: "fallback",
		reason: "activation-failed",
		providers: {
			[firstCapability]: fallbackIds.get(firstCapability),
			[secondCapability]: fallbackIds.get(secondCapability),
		},
	});
	// Authored intent is untouched, including config and unknown fields.
	expect((await session.snapshot()).providers).toEqual(authored);
	await session.attachSurface({
		surfaceId: "fallback-surface",
		kind: "headless-texture",
		width: 16,
		height: 16,
		version: 1,
	});
	const render = await session.render({
		sessionId: session.describe().sessionId,
		surfaceId: "fallback-surface",
		sceneId: "provider-session",
		timeMicroseconds: 0,
		width: 16,
		height: 16,
		sources: [],
	});
	expect(render.providers).toEqual(live);
	const exportJob = session.export({
		sessionId: session.describe().sessionId,
		jobId: "fallback-export",
		sceneId: "provider-session",
		destination: {
			mediaId: "out-fallback",
			kind: "native-path",
			locator: "/tmp/out.mp4",
		},
		startMicroseconds: 0,
		endMicroseconds: 1,
	});
	expect(exportedProviderSet).toEqual(live);
	expect((await exportJob.result()).status).toBe("failed");
	for (const nextCapability of primaryIds.keys()) {
		expect(
			getActiveProviderLease(session, nextCapability)?.descriptor,
		).toMatchObject({
			providerId: fallbackIds.get(nextCapability),
		});
	}
	expect(events).toEqual([
		`acquire:${primaryIds.get(firstCapability)}`,
		`acquire:${primaryIds.get(secondCapability)}`,
		`activate:${primaryIds.get(firstCapability)}`,
		`dispose:${primaryIds.get(firstCapability)}`,
		`dispose:${primaryIds.get(secondCapability)}`,
		`acquire:${fallbackIds.get(firstCapability)}`,
		`acquire:${fallbackIds.get(secondCapability)}`,
		`activate:${fallbackIds.get(firstCapability)}`,
		`activate:${fallbackIds.get(secondCapability)}`,
	]);
	await session.dispose();
	expect(events.slice(-4)).toEqual([
		`deactivate:${fallbackIds.get(firstCapability)}`,
		`deactivate:${fallbackIds.get(secondCapability)}`,
		`dispose:${fallbackIds.get(firstCapability)}`,
		`dispose:${fallbackIds.get(secondCapability)}`,
	]);
});

test("explicit selection clears a stale startup fallback diagnosis and reports the live identity", async () => {
	const primaryProviderId = "org.rimecut.diagnosis-primary";
	const publicFallbackId = "org.rimecut.diagnosis-fallback";
	const replacementProviderId = "org.rimecut.diagnosis-replacement";
	const catalog = new ProviderCatalog();
	const register = (nextProviderId: string, failActivation: boolean) => {
		const item = { ...descriptor, providerId: nextProviderId };
		catalog.register({
			descriptor: item,
			async acquire() {
				return {
					descriptor: item,
					implementation: {},
					async activate() {
						if (failActivation) throw new Error("activation failed");
					},
					async drain() {},
					async deactivate() {},
					async dispose() {},
				};
			},
		});
	};
	register(primaryProviderId, true);
	register(publicFallbackId, false);
	register(replacementProviderId, false);
	const engine = createInMemoryEngine({
		capabilities: [
			{
				capability,
				providers: [primaryProviderId, publicFallbackId, replacementProviderId],
			},
		],
		providerCatalog: catalog,
		publicFallback: { [capability]: publicFallbackId },
		platform: "web",
	});
	const session = await engine.openSession({
		document: {
			...document,
			providers: {
				[capability]: {
					providerId: primaryProviderId,
					capabilityVersion: "v1",
					config: { mode: "authored" },
				},
			},
		},
	});

	expect(session.describe().providerResolution).toEqual({
		kind: "fallback",
		reason: "activation-failed",
		providers: { [capability]: publicFallbackId },
	});

	const result = await session.selectProvider({
		capability,
		selection: { providerId: replacementProviderId, capabilityVersion: "v1" },
	});

	expect(result.status).toBe("applied");
	expect(session.describe().providers[capability]?.providerId).toBe(
		replacementProviderId,
	);
	// The startup activation failure no longer describes the live set: the
	// explicit selection was honored and the diagnosis must not stay stale.
	expect(session.describe().providerResolution).toEqual({
		kind: "resolved",
		providers: { [capability]: replacementProviderId },
	});
	await session.dispose();
});

test("startup fallback without an authored pin stays diagnosed until explicitly superseded", async () => {
	const primaryProviderId = "org.rimecut.zero-primary";
	const publicFallbackId = "org.rimecut.zero-public";
	const catalog = new ProviderCatalog();
	const register = (nextProviderId: string, failActivation: boolean) => {
		const item = { ...descriptor, providerId: nextProviderId };
		catalog.register({
			descriptor: item,
			async acquire() {
				return {
					descriptor: item,
					implementation: {},
					async activate() {
						if (failActivation) throw new Error("activation failed");
					},
					async drain() {},
					async deactivate() {},
					async dispose() {},
				};
			},
		});
	};
	register(primaryProviderId, true);
	register(publicFallbackId, false);
	const session = await createInMemoryEngine({
		capabilities: [
			{ capability, providers: [primaryProviderId, publicFallbackId] },
		],
		providerCatalog: catalog,
		publicFallback: { [capability]: publicFallbackId },
		platform: "web",
	}).openSession({
		document: { ...document, providers: {} },
	});

	// The zero-plugin baseline resolved, activation failed, and the whole set
	// fell back. No authored pin exists, but the fallback still happened.
	expect((await session.snapshot()).providers).toEqual({});
	expect(session.describe().providers[capability]?.providerId).toBe(
		publicFallbackId,
	);
	expect(session.describe().providerResolution).toEqual({
		kind: "fallback",
		reason: "activation-failed",
		providers: { [capability]: publicFallbackId },
	});

	// Selecting the already-live fallback identity is still an explicit
	// resolution and supersedes the startup diagnosis.
	await session.selectProvider({
		capability,
		selection: { providerId: publicFallbackId, capabilityVersion: "v1" },
	});
	expect(session.describe().providerResolution).toEqual({
		kind: "resolved",
		providers: { [capability]: publicFallbackId },
	});
	await session.dispose();
});

test("historic provider identities are canonicalized before acquisition while config and unknown data survive", async () => {
	const legacyProviderId = "com.rimecut.tracking-yolov8n";
	const canonicalProviderId = "org.rimecut.tracking-yolov8n";
	const identityCapability = "compute.tracking.track/v1";
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	// The registry only knows the canonical identity: a legacy key that
	// reached the catalog would fail resolution instead of acquiring.
	catalog.register(
		factoryWithEvents(
			{
				...descriptor,
				capability: identityCapability,
				providerId: canonicalProviderId,
			},
			events,
		),
	);
	const engine = createInMemoryEngine({
		capabilities: [
			{ capability: identityCapability, providers: [canonicalProviderId] },
		],
		providerCatalog: catalog,
		platform: "web",
	});
	const authoredRevision = { counter: 7, hash: "f".repeat(64) };
	const session = await engine.openSession({
		document: {
			...document,
			revision: authoredRevision,
			providers: {
				[identityCapability]: {
					providerId: legacyProviderId,
					capabilityVersion: "v1",
					config: { threshold: 0.6, label: legacyProviderId },
					opaqueExtension: { preserve: true },
				},
				"runtime.example/v1": {
					providerId: "com.example.provider",
					capabilityVersion: "v1",
				},
			},
		},
	});
	const expectedSelection = {
		providerId: canonicalProviderId,
		capabilityVersion: "v1",
		config: { threshold: 0.6, label: legacyProviderId },
		opaqueExtension: { preserve: true },
	};

	expect(events).toEqual([
		`acquire:${canonicalProviderId}`,
		`activate:${canonicalProviderId}`,
	]);
	expect(session.describe().providers[identityCapability]).toEqual(
		expectedSelection,
	);
	expect(session.describe().providerResolution).toEqual({
		kind: "resolved",
		providers: { [identityCapability]: canonicalProviderId },
	});
	const snapshot = await session.snapshot();
	expect(snapshot.providers[identityCapability]).toEqual(expectedSelection);
	// Unknown third-party identities and the authored revision are untouched.
	expect(snapshot.providers["runtime.example/v1"]).toEqual({
		providerId: "com.example.provider",
		capabilityVersion: "v1",
	});
	expect(snapshot.revision).toEqual(authoredRevision);
	await session.dispose();
});

test("user provider preferences are canonicalized before acquisition", async () => {
	const legacyProviderId = "com.rimecut.rimeflow-gyro";
	const canonicalProviderId = "org.rimecut.rimeflow-gyro";
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register(
		factoryWithEvents(
			{ ...descriptor, providerId: canonicalProviderId },
			events,
		),
	);
	const session = await createInMemoryEngine({
		capabilities: [{ capability, providers: [canonicalProviderId] }],
		providerCatalog: catalog,
		platform: "web",
	}).openSession({
		document: { ...document, providers: {} },
		userProviders: {
			[capability]: {
				providerId: legacyProviderId,
				capabilityVersion: "v1",
			},
		},
	});

	expect(events).toEqual([
		`acquire:${canonicalProviderId}`,
		`activate:${canonicalProviderId}`,
	]);
	expect(session.describe().providers[capability]?.providerId).toBe(
		canonicalProviderId,
	);
	expect((await session.snapshot()).providers[capability]?.providerId).toBe(
		canonicalProviderId,
	);
	await session.dispose();
});

test("direct set-provider acquires and patches the canonical identity while hashing the raw payload", async () => {
	const legacyProviderId = "com.rimecut.rimeflow-onnx-base";
	const canonicalProviderId = "org.rimecut.rimeflow-onnx-base";
	const events: string[] = [];
	const hashInputs: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register(
		factoryWithEvents(
			{ ...descriptor, providerId: canonicalProviderId },
			events,
		),
	);
	const engine = createInMemoryEngine({
		capabilities: [{ capability, providers: [canonicalProviderId] }],
		providerCatalog: catalog,
		platform: "web",
		hashFactory: async (input) => {
			hashInputs.push(input);
			return "a".repeat(64);
		},
	});
	const session = await engine.openSession({
		document: { ...document, providers: {} },
	});
	const providerEvents: string[] = [];
	session.subscribe((event) => {
		if (event.type === "provider-changed")
			providerEvents.push(event.providerId);
	});
	const command = {
		kind: "project.set-provider" as const,
		commandId: "legacy-set-provider",
		expectedRevision: 0,
		payload: {
			capability,
			providerId: legacyProviderId,
			capabilityVersion: "v1",
			config: { device: "cpu" },
		},
	};

	const result = await session.apply(command);

	expect(result.status).toBe("applied");
	if (result.status !== "applied") return;
	expect(result.document.providers[capability]).toEqual({
		providerId: canonicalProviderId,
		capabilityVersion: "v1",
		config: { device: "cpu" },
	});
	expect(result.patch.ops).toEqual([
		{
			op: "add",
			path: "/providers/compute.test.session~1v1",
			value: {
				providerId: canonicalProviderId,
				capabilityVersion: "v1",
				config: { device: "cpu" },
			},
		},
	]);
	expect(session.describe().providers[capability]?.providerId).toBe(
		canonicalProviderId,
	);
	expect(
		getActiveProviderLease(session, capability)?.descriptor.providerId,
	).toBe(canonicalProviderId);
	expect(events).toEqual([
		`acquire:${canonicalProviderId}`,
		`activate:${canonicalProviderId}`,
	]);
	expect(result.nextRevision.counter).toBe(1);
	expect(providerEvents).toEqual([canonicalProviderId]);
	// The revision hash still consumes the caller's raw payload, not the
	// canonical effective selection.
	expect(hashInputs).toHaveLength(1);
	expect(hashInputs[0]).toContain(legacyProviderId);

	// Replaying the same raw command returns the cached result without a
	// second acquisition; the same id with a different raw payload rejects.
	const replay = await session.apply(command);
	expect(replay).toEqual(result);
	const conflict = await session.apply({
		...command,
		payload: { ...command.payload, providerId: canonicalProviderId },
	});
	expect(conflict.status).toBe("failed");
	expect(events).toHaveLength(2);

	// Re-configuring the same canonical identity keeps the lease and emits no
	// synthetic provider-changed event.
	const reconfigured = await session.apply({
		kind: "project.set-provider",
		commandId: "canonical-reconfigure",
		expectedRevision: 1,
		payload: {
			capability,
			providerId: canonicalProviderId,
			capabilityVersion: "v1",
			config: { device: "gpu" },
		},
	});
	expect(reconfigured.status).toBe("applied");
	if (reconfigured.status === "applied") {
		expect(reconfigured.nextRevision.counter).toBe(2);
		expect(reconfigured.document.providers[capability]?.config).toEqual({
			device: "gpu",
		});
	}
	expect(providerEvents).toEqual([canonicalProviderId]);
	expect(events).toHaveLength(2);
	await session.dispose();
});

interface RecordingExportJob {
	readonly job: ExportJob;
	readonly release: (result: ExportResult) => void;
	started(): boolean;
}

function recordingExportJob(
	jobId: string,
	events: string[],
): RecordingExportJob {
	let status: ExportJobStatus = "queued";
	let cancelled = false;
	let started = false;
	let resolveResult!: (result: ExportResult) => void;
	const resultPromise = new Promise<ExportResult>((resolve) => {
		resolveResult = resolve;
	});
	const job: ExportJob = {
		jobId,
		get status() {
			return status;
		},
		async cancel() {
			cancelled = true;
			if (status === "queued" || status === "running") status = "cancelled";
			events.push(`cancel:${jobId}`);
		},
		progress(listener) {
			listener({
				jobId,
				status,
				completedMicroseconds: 0,
				totalMicroseconds: 1,
			});
			return { unsubscribe: () => {} };
		},
		result() {
			if (!cancelled) {
				started = true;
				events.push(`start:${jobId}`);
			}
			return resultPromise.then((result) => {
				status = cancelled ? "cancelled" : result.status;
				return { ...result, status };
			});
		},
	};
	return { job, release: resolveResult, started: () => started };
}

function exportRequest(sessionId: string, jobId: string) {
	return {
		sessionId,
		jobId,
		sceneId: "provider-session",
		destination: {
			mediaId: `out-${jobId}`,
			kind: "native-path" as const,
			locator: "/tmp/out.mp4",
		},
		startMicroseconds: 0,
		endMicroseconds: 1,
	};
}

test("session dispose cancels and awaits an active export before releasing providers", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register(factoryWithEvents(descriptor, events));
	const recording = recordingExportJob("active-job", events);
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		exportJobFactory: () => recording.job,
	});
	const session = await engine.openSession({ document });
	const exported = session.export(
		exportRequest(session.describe().sessionId, "active-job"),
	);
	const running = exported.result();
	expect(recording.started()).toBe(true);

	const disposal = session.dispose();
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(events).toContain("cancel:active-job");
	expect(events.some((event) => event.startsWith("deactivate:"))).toBe(false);

	recording.release({ jobId: "active-job", status: "cancelled" });
	await disposal;
	await running;
	const cancelIndex = events.indexOf("cancel:active-job");
	const deactivateIndex = events.indexOf(`deactivate:${providerId}`);
	expect(deactivateIndex).toBeGreaterThan(cancelIndex);
	expect(events.indexOf(`dispose:${providerId}`)).toBeGreaterThan(
		deactivateIndex,
	);
});

test("session dispose cancels a queued export without starting host IO", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register(factoryWithEvents(descriptor, events));
	const recording = recordingExportJob("queued-job", events);
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		exportJobFactory: () => recording.job,
	});
	const session = await engine.openSession({ document });
	session.export(exportRequest(session.describe().sessionId, "queued-job"));

	const disposal = session.dispose();
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(recording.started()).toBe(false);
	expect(events).toContain("cancel:queued-job");
	expect(events.some((event) => event.startsWith("deactivate:"))).toBe(false);

	recording.release({ jobId: "queued-job", status: "cancelled" });
	await disposal;
});

test("completed export jobs are removed and are not cancelled again on dispose", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register(factoryWithEvents(descriptor, events));
	const recording = recordingExportJob("completed-job", events);
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		exportJobFactory: () => recording.job,
	});
	const session = await engine.openSession({ document });
	const exported = session.export(
		exportRequest(session.describe().sessionId, "completed-job"),
	);
	recording.release({ jobId: "completed-job", status: "succeeded" });
	expect((await exported.result()).status).toBe("succeeded");
	const cancelledBeforeDispose = events.filter((event) =>
		event.startsWith("cancel:"),
	);

	await session.dispose();
	expect(events.filter((event) => event.startsWith("cancel:"))).toEqual(
		cancelledBeforeDispose,
	);
	expect(events).toContain(`deactivate:${providerId}`);
});

test("a duplicate live export id fails before the factory is called again", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register(factoryWithEvents(descriptor, events));
	const recording = recordingExportJob("shared-job", events);
	let factoryCalls = 0;
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		exportJobFactory: () => {
			factoryCalls += 1;
			return recording.job;
		},
	});
	const session = await engine.openSession({ document });
	const sessionId = session.describe().sessionId;

	const first = session.export(exportRequest(sessionId, "shared-job"));
	const duplicate = session.export(exportRequest(sessionId, "shared-job"));

	expect(first.status).toBe("queued");
	expect(duplicate.status).toBe("failed");
	const duplicateResult = await duplicate.result();
	expect(duplicateResult.status).toBe("failed");
	expect(duplicateResult.error?.code).toBe("export-failed");
	expect(factoryCalls).toBe(1);

	recording.release({ jobId: "shared-job", status: "cancelled" });
	await first.cancel();
	expect((await first.result()).status).toBe("cancelled");
	await session.dispose();
});

test("a duplicate live export id keeps the original job cancellable and draining before provider release", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register(factoryWithEvents(descriptor, events));
	const recording = recordingExportJob("shared-job", events);
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		exportJobFactory: () => recording.job,
	});
	const session = await engine.openSession({ document });
	const sessionId = session.describe().sessionId;

	const first = session.export(exportRequest(sessionId, "shared-job"));
	const running = first.result();
	expect(recording.started()).toBe(true);
	const duplicate = session.export(exportRequest(sessionId, "shared-job"));
	expect(duplicate.status).toBe("failed");
	expect(events.filter((event) => event === "cancel:shared-job")).toHaveLength(
		0,
	);

	const disposal = session.dispose();
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(events.filter((event) => event === "cancel:shared-job")).toHaveLength(
		1,
	);
	expect(events.some((event) => event.startsWith("deactivate:"))).toBe(false);

	recording.release({ jobId: "shared-job", status: "cancelled" });
	await disposal;
	const result = await running;
	expect(result.status).toBe("cancelled");
	const cancelIndex = events.indexOf("cancel:shared-job");
	const deactivateIndex = events.indexOf(`deactivate:${providerId}`);
	expect(deactivateIndex).toBeGreaterThan(cancelIndex);
});

test("a factory failure releases the export id and a terminal result permits reuse", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register(factoryWithEvents(descriptor, events));
	const recording = recordingExportJob("reused-job", events);
	const replacement = recordingExportJob("reused-job", events);
	let factoryCalls = 0;
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		exportJobFactory: () => {
			factoryCalls += 1;
			if (factoryCalls === 1) throw new Error("host unavailable");
			return factoryCalls === 2 ? recording.job : replacement.job;
		},
	});
	const session = await engine.openSession({ document });
	const sessionId = session.describe().sessionId;

	const failed = session.export(exportRequest(sessionId, "reused-job"));
	expect(failed.status).toBe("failed");
	expect((await failed.result()).status).toBe("failed");

	const retried = session.export(exportRequest(sessionId, "reused-job"));
	expect(retried.status).toBe("queued");
	expect(factoryCalls).toBe(2);
	recording.release({ jobId: "reused-job", status: "succeeded" });
	expect((await retried.result()).status).toBe("succeeded");

	// The terminal result released the live id, so the same id is reusable.
	const reused = session.export(exportRequest(sessionId, "reused-job"));
	expect(reused.status).toBe("queued");
	expect(factoryCalls).toBe(3);
	replacement.release({ jobId: "reused-job", status: "succeeded" });
	expect((await reused.result()).status).toBe("succeeded");
	await session.dispose();
});

test("queued export retains its active provider set until its terminal result", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register(factoryWithEvents(descriptor, events));
	catalog.register(
		factoryWithEvents(
			{ ...descriptor, providerId: "org.rimecut.next-provider" },
			events,
		),
	);
	const recording = recordingExportJob("provider-bound", events);
	const engine = createInMemoryEngine({
		providerCatalog: catalog,
		exportJobFactory: () => recording.job,
	});
	const session = await engine.openSession({ document });
	const before = await session.snapshot();
	const job = session.export(
		exportRequest(session.describe().sessionId, "provider-bound"),
	);
	const selection = {
		capability,
		selection: {
			providerId: "org.rimecut.next-provider",
			capabilityVersion: "v1",
		},
	};
	const result = await session.selectProvider(selection);
	expect(result.status).toBe("failed");
	expect(await session.snapshot()).toEqual(before);
	expect(events).not.toContain(`deactivate:${providerId}`);
	recording.release({ jobId: job.jobId, status: "cancelled" });
	await job.cancel();
	await job.result();
	expect((await session.selectProvider(selection)).status).toBe("applied");
	await session.dispose();
});

test("provider set crosses GPU bindings atomically and replays one revision", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	const codec = "runtime.media.codec/v1";
	const gpu = "runtime.gpu.device/v1";
	for (const capability of [codec, gpu]) {
		for (const binding of ["web", "native"]) {
			catalog.register(
				factoryWithEvents(
					{
						...descriptor,
						capability,
						providerId: "org.test." + binding,
						compatibility: { gpuBinding: binding },
					},
					events,
				),
			);
		}
	}
	const session = await createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
	}).openSession({
		document: {
			...document,
			providers: Object.fromEntries(
				[codec, gpu].map((key) => [
					key,
					{ providerId: "org.test.web", capabilityVersion: "v1" },
				]),
			),
		},
	});
	events.length = 0;
	const command = {
		kind: "project.set-providers" as const,
		commandId: "whole-set",
		expectedRevision: 0,
		payload: {
			providers: Object.fromEntries(
				[codec, gpu].map((key) => [
					key,
					{ providerId: "org.test.native", capabilityVersion: "v1" },
				]),
			),
		},
	};
	const result = await session.apply(command);
	expect(result.status).toBe("applied");
	expect(session.describe().revision.counter).toBe(1);
	expect(
		Object.values(session.describe().providers).map((p) => p.providerId),
	).toEqual(["org.test.native", "org.test.native"]);
	const firstDeactivate = events.findIndex((e) => e.startsWith("deactivate:"));
	expect(
		events.slice(0, firstDeactivate).filter((e) => e.startsWith("acquire:")),
	).toHaveLength(2);
	const beforeReplay = [...events];
	expect(await session.apply(command)).toEqual(result);
	expect(events).toEqual(beforeReplay);
	await session.dispose();
});

test.each([
	"acquire",
	"drain",
	"activate",
	"recover",
	"dispose",
	"incompatible",
] as const)("whole provider set failure at %s preserves commit semantics and drains all leases", async (stage) => {
	const catalog = new ProviderCatalog();
	const log: string[] = [];
	const capabilities = ["runtime.media.codec/v1", "runtime.gpu.device/v1"];
	let recovery = false;
	for (const capability of capabilities)
		for (const binding of ["web", "native"]) {
			const item = {
				...descriptor,
				capability,
				providerId: "org.test." + binding,
				compatibility: {
					gpuBinding:
						stage === "incompatible" &&
						capability === capabilities[1] &&
						binding === "native"
							? "other"
							: binding,
				},
			};
			catalog.register({
				descriptor: item,
				async acquire() {
					log.push("acquire:" + capability + ":" + binding);
					if (
						stage === "acquire" &&
						binding === "native" &&
						capability === capabilities[0]
					)
						throw new Error("acquire failed");
					return {
						descriptor: item,
						implementation: {},
						async drain() {
							log.push("drain:" + capability + ":" + binding);
							if (stage === "drain" && binding === "web")
								throw new Error("drain failed after suspension");
						},
						async deactivate() {
							log.push("deactivate:" + capability + ":" + binding);
							recovery = true;
						},
						async activate() {
							log.push("activate:" + capability + ":" + binding);
							if (
								binding === "native" &&
								capability === capabilities[0] &&
								(stage === "activate" || stage === "recover")
							)
								throw new Error("activation failed");
							if (stage === "recover" && binding === "web" && recovery)
								throw new Error("recovery failed");
						},
						async dispose() {
							log.push("dispose:" + capability + ":" + binding);
							if (stage === "dispose" && binding === "web")
								throw new Error("dispose failed");
						},
					};
				},
			});
		}
	const session = await createInMemoryEngine({
		providerCatalog: catalog,
		platform: "web",
	}).openSession({
		document: {
			...document,
			providers: Object.fromEntries(
				capabilities.map((k) => [
					k,
					{ providerId: "org.test.web", capabilityVersion: "v1" },
				]),
			),
		},
	});
	log.length = 0;
	const command = {
		kind: "project.set-providers" as const,
		commandId: "set-failing-pair",
		expectedRevision: 0,
		payload: {
			providers: Object.fromEntries(
				capabilities.map((k) => [
					k,
					{ providerId: "org.test.native", capabilityVersion: "v1" },
				]),
			),
		},
	};
	const result = await session.apply(command);
	expect(result.status).toBe("failed");
	if (result.status !== "failed") throw new Error("expected failed command");
	expect(result.error.detail?.committed).toBe(stage === "dispose");
	expect(session.describe().revision.counter).toBe(stage === "dispose" ? 1 : 0);
	if (stage === "incompatible" || stage === "acquire")
		expect(log.some((e) => e.startsWith("drain:"))).toBe(false);
	if (stage === "activate")
		expect(
			log.filter((e) => e.startsWith("activate:") && e.endsWith(":web")),
		).toHaveLength(2);
	if (stage === "recover" || stage === "dispose") {
		const before = [...log];
		expect(await session.apply(command)).toEqual(result);
		expect(log).toEqual(before);
		expect(session.describe().state).toBe("disposed");
	} else await session.dispose();
});
