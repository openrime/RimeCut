import { expect, test } from "bun:test";
import {
	ProviderCatalog,
	type ProviderDefinitionDescriptor,
	type ProviderLease,
	type RuntimeProviderFactory,
} from "./provider-catalog";

const descriptor: ProviderDefinitionDescriptor = {
	providerId: "org.rimecut.test-provider",
	capability: "compute.test.operation/v1",
	capabilityVersion: "v1",
	priority: "fallback",
	platforms: ["web"],
};

function factory(events: string[]): RuntimeProviderFactory<{ id: string }> {
	return {
		descriptor,
		async acquire() {
			events.push("acquire");
			return {
				descriptor,
				implementation: { id: "implementation" },
				async activate() {
					events.push("activate");
				},
				async drain() {
					events.push("drain");
				},
				async deactivate() {
					events.push("deactivate");
				},
				async dispose() {
					events.push("dispose");
				},
			} satisfies ProviderLease<{ id: string }>;
		},
	};
}

test("provider catalog registers descriptors without serializing implementations", () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register(factory(events));

	expect(catalog.listCapabilities()).toEqual([
		{
			capability: descriptor.capability,
			providers: [descriptor.providerId],
		},
	]);
	expect(JSON.stringify(catalog.listCapabilities())).not.toContain(
		"implementation",
	);
	expect(events).toEqual([]);
});

test("provider catalog acquires independent leases with explicit lifecycle", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	catalog.register(factory(events));

	const first = await catalog.acquire({
		capabilities: [descriptor.capability],
		sessionId: "session-1",
		platform: "web",
		preferred: { [descriptor.capability]: descriptor.providerId },
	});
	const second = await catalog.acquire({
		capabilities: [descriptor.capability],
		sessionId: "session-2",
		platform: "web",
		preferred: { [descriptor.capability]: descriptor.providerId },
	});

	expect(first.leases.get(descriptor.capability)).not.toBe(
		second.leases.get(descriptor.capability),
	);
	await first.leases.get(descriptor.capability)?.activate();
	await first.leases.get(descriptor.capability)?.drain();
	await first.leases.get(descriptor.capability)?.deactivate();
	await first.leases.get(descriptor.capability)?.dispose();
	expect(events).toEqual([
		"acquire",
		"acquire",
		"activate",
		"drain",
		"deactivate",
		"dispose",
	]);
});

test("provider resolution honors preference before priority and filters platforms", async () => {
	const catalog = new ProviderCatalog();
	const registered: string[] = [];
	const make = (
		providerId: string,
		priority: "primary" | "fallback",
		platforms: ProviderDefinitionDescriptor["platforms"],
	): RuntimeProviderFactory => ({
		descriptor: { ...descriptor, providerId, priority, platforms },
		async acquire() {
			registered.push(providerId);
			return {
				descriptor: this.descriptor,
				implementation: {},
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {},
			};
		},
	});
	catalog.register(make("org.rimecut.fallback", "fallback", ["web"]));
	catalog.register(make("org.rimecut.primary", "primary", ["web"]));
	catalog.register(make("org.rimecut.android", "primary", ["android"]));

	await catalog.acquire({
		sessionId: "priority",
		platform: "web",
		capabilities: [descriptor.capability],
	});
	await catalog.acquire({
		sessionId: "preferred",
		platform: "web",
		capabilities: [descriptor.capability],
		preferred: { [descriptor.capability]: "org.rimecut.fallback" },
	});

	expect(registered).toEqual(["org.rimecut.primary", "org.rimecut.fallback"]);
});

test("provider resolution rejects a missing preferred provider instead of silently changing project lock", async () => {
	const catalog = new ProviderCatalog();
	catalog.register(factory([]));
	await expect(
		catalog.acquire({
			sessionId: "locked",
			platform: "web",
			capabilities: [descriptor.capability],
			preferred: { [descriptor.capability]: "org.rimecut.missing" },
		}),
	).rejects.toThrow("preferred provider unavailable");
});

test("provider resolution rejects incompatible handles atomically", async () => {
	const catalog = new ProviderCatalog();
	const make = (
		item: ProviderDefinitionDescriptor,
	): RuntimeProviderFactory => ({
		descriptor: item,
		async acquire() {
			throw new Error("must not acquire incompatible set");
		},
	});
	catalog.register(
		make({
			...descriptor,
			capability: "runtime.test.codec/v1",
			compatibility: { frameHandle: "video-frame" },
		}),
	);
	catalog.register(
		make({
			...descriptor,
			providerId: "org.rimecut.test-gpu",
			capability: "runtime.test.gpu/v1",
			compatibility: { frameHandle: "native-texture" },
		}),
	);

	await expect(
		catalog.acquire({
			sessionId: "incompatible",
			platform: "web",
			capabilities: ["runtime.test.codec/v1", "runtime.test.gpu/v1"],
		}),
	).rejects.toThrow("provider compatibility mismatch");
});
test("provider resolution replaces the complete set with public fallback atomically", async () => {
	const acquired: string[] = [];
	const catalog = new ProviderCatalog();
	const make = (
		capability: string,
		providerId: string,
		compatibility: string,
	): RuntimeProviderFactory => ({
		descriptor: {
			...descriptor,
			capability,
			providerId,
			compatibility: { providerSet: compatibility },
		},
		async acquire() {
			acquired.push(providerId);
			return {
				descriptor: this.descriptor,
				implementation: {},
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {},
			};
		},
	});
	catalog.register(
		make("runtime.test.codec/v1", "org.rimecut.native-codec", "native"),
	);
	catalog.register(make("runtime.test.gpu/v1", "org.rimecut.web-gpu", "web"));
	catalog.register(
		make("runtime.test.codec/v1", "org.rimecut.web-codec", "web"),
	);

	const result = await catalog.acquire({
		sessionId: "fallback",
		platform: "web",
		capabilities: ["runtime.test.codec/v1", "runtime.test.gpu/v1"],
		preferred: { "runtime.test.codec/v1": "org.rimecut.native-codec" },
		publicFallback: {
			"runtime.test.codec/v1": "org.rimecut.web-codec",
			"runtime.test.gpu/v1": "org.rimecut.web-gpu",
		},
	});

	expect(acquired).toEqual(["org.rimecut.web-codec", "org.rimecut.web-gpu"]);
	expect(result.resolution).toEqual({
		kind: "fallback",
		reason: "incompatible",
		providers: new Map([
			["runtime.test.codec/v1", "org.rimecut.web-codec"],
			["runtime.test.gpu/v1", "org.rimecut.web-gpu"],
		]),
	});
});

test("provider acquisition failure retries the complete public fallback set", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	const make = (
		capability: string,
		providerId: string,
		failAcquire: boolean,
	): RuntimeProviderFactory => ({
		descriptor: {
			...descriptor,
			capability,
			providerId,
			compatibility: {
				providerSet: providerId.includes("web") ? "web" : "native",
			},
		},
		async acquire() {
			events.push(`acquire:${providerId}`);
			if (failAcquire) throw new Error(`acquire failed: ${providerId}`);
			return {
				descriptor: this.descriptor,
				implementation: {},
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {
					events.push(`dispose:${providerId}`);
				},
			};
		},
	});
	catalog.register(
		make("runtime.test.codec/v1", "org.rimecut.native-codec", false),
	);
	catalog.register(
		make("runtime.test.codec/v1", "org.rimecut.web-codec", false),
	);
	catalog.register(make("runtime.test.gpu/v1", "org.rimecut.native-gpu", true));
	catalog.register(make("runtime.test.gpu/v1", "org.rimecut.web-gpu", false));

	const result = await catalog.acquire({
		sessionId: "acquire-fallback",
		platform: "web",
		capabilities: ["runtime.test.codec/v1", "runtime.test.gpu/v1"],
		preferred: {
			"runtime.test.codec/v1": "org.rimecut.native-codec",
			"runtime.test.gpu/v1": "org.rimecut.native-gpu",
		},
		publicFallback: {
			"runtime.test.codec/v1": "org.rimecut.web-codec",
			"runtime.test.gpu/v1": "org.rimecut.web-gpu",
		},
	});

	expect(
		[...result.leases.values()].map((lease) => lease.descriptor.providerId),
	).toEqual(["org.rimecut.web-codec", "org.rimecut.web-gpu"]);
	expect(events).toEqual([
		"acquire:org.rimecut.native-codec",
		"acquire:org.rimecut.native-gpu",
		"dispose:org.rimecut.native-codec",
		"acquire:org.rimecut.web-codec",
		"acquire:org.rimecut.web-gpu",
	]);
	expect(result.resolution).toEqual({
		kind: "fallback",
		reason: "acquire-failed",
		providers: new Map([
			["runtime.test.codec/v1", "org.rimecut.web-codec"],
			["runtime.test.gpu/v1", "org.rimecut.web-gpu"],
		]),
	});
});

test("provider activation failure retries the complete public fallback set", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	const make = (
		capability: string,
		providerId: string,
		failActivation: boolean,
	): RuntimeProviderFactory => ({
		descriptor: {
			...descriptor,
			capability,
			providerId,
		},
		async acquire() {
			events.push(`acquire:${providerId}`);
			return {
				descriptor: this.descriptor,
				implementation: {},
				async activate() {
					events.push(`activate:${providerId}`);
					if (failActivation) throw new Error(`activate failed: ${providerId}`);
				},
				async drain() {},
				async deactivate() {},
				async dispose() {
					events.push(`dispose:${providerId}`);
				},
			};
		},
	});
	catalog.register(
		make("runtime.test.codec/v1", "org.rimecut.native-codec", true),
	);
	catalog.register(
		make("runtime.test.codec/v1", "org.rimecut.web-codec", false),
	);
	catalog.register(make("runtime.test.gpu/v1", "org.rimecut.native-gpu", true));
	catalog.register(make("runtime.test.gpu/v1", "org.rimecut.web-gpu", false));

	const result = await catalog.acquire({
		sessionId: "activate-fallback",
		platform: "web",
		capabilities: ["runtime.test.codec/v1", "runtime.test.gpu/v1"],
		preferred: {
			"runtime.test.codec/v1": "org.rimecut.native-codec",
			"runtime.test.gpu/v1": "org.rimecut.native-gpu",
		},
		publicFallback: {
			"runtime.test.codec/v1": "org.rimecut.web-codec",
			"runtime.test.gpu/v1": "org.rimecut.web-gpu",
		},
	});

	await result.activate();
	expect(
		[...result.leases.values()].map((lease) => lease.descriptor.providerId),
	).toEqual(["org.rimecut.web-codec", "org.rimecut.web-gpu"]);
	expect(events).toEqual([
		"acquire:org.rimecut.native-codec",
		"acquire:org.rimecut.native-gpu",
		"activate:org.rimecut.native-codec",
		"dispose:org.rimecut.native-codec",
		"dispose:org.rimecut.native-gpu",
		"acquire:org.rimecut.web-codec",
		"acquire:org.rimecut.web-gpu",
		"activate:org.rimecut.web-codec",
		"activate:org.rimecut.web-gpu",
	]);
	expect(result.resolution).toEqual({
		kind: "fallback",
		reason: "activation-failed",
		providers: new Map([
			["runtime.test.codec/v1", "org.rimecut.web-codec"],
			["runtime.test.gpu/v1", "org.rimecut.web-gpu"],
		]),
	});
});

test("an already-selected public fallback set is not acquired twice after failure", async () => {
	let attempts = 0;
	const catalog = new ProviderCatalog();
	catalog.register({
		descriptor: {
			...descriptor,
			providerId: "org.rimecut.web-codec",
			capability: "runtime.test.codec/v1",
		},
		async acquire() {
			attempts += 1;
			throw new Error("public provider failed");
		},
	});

	await expect(
		catalog.acquire({
			sessionId: "public-failure",
			platform: "web",
			capabilities: ["runtime.test.codec/v1"],
			preferred: {
				"runtime.test.codec/v1": "org.rimecut.web-codec",
			},
			publicFallback: {
				"runtime.test.codec/v1": "org.rimecut.web-codec",
			},
		}),
	).rejects.toThrow("public provider failed");
	expect(attempts).toBe(1);
});

test("cleanup failure prevents public fallback acquisition", async () => {
	const events: string[] = [];
	const catalog = new ProviderCatalog();
	const make = (
		capability: string,
		providerId: string,
		behavior: "ok" | "acquire-fails" | "dispose-fails",
	): RuntimeProviderFactory => ({
		descriptor: { ...descriptor, capability, providerId },
		async acquire() {
			events.push(`acquire:${providerId}`);
			if (behavior === "acquire-fails") throw new Error("acquire failed");
			return {
				descriptor: this.descriptor,
				implementation: {},
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {
					events.push(`dispose:${providerId}`);
					if (behavior === "dispose-fails") throw new Error("dispose failed");
				},
			};
		},
	});
	catalog.register(
		make("runtime.test.codec/v1", "org.rimecut.native-codec", "dispose-fails"),
	);
	catalog.register(
		make("runtime.test.gpu/v1", "org.rimecut.native-gpu", "acquire-fails"),
	);
	catalog.register(
		make("runtime.test.codec/v1", "org.rimecut.web-codec", "ok"),
	);
	catalog.register(make("runtime.test.gpu/v1", "org.rimecut.web-gpu", "ok"));

	await expect(
		catalog.acquire({
			sessionId: "cleanup-failure",
			platform: "web",
			capabilities: ["runtime.test.codec/v1", "runtime.test.gpu/v1"],
			preferred: {
				"runtime.test.codec/v1": "org.rimecut.native-codec",
				"runtime.test.gpu/v1": "org.rimecut.native-gpu",
			},
			publicFallback: {
				"runtime.test.codec/v1": "org.rimecut.web-codec",
				"runtime.test.gpu/v1": "org.rimecut.web-gpu",
			},
		}),
	).rejects.toThrow("dispose failed");
	expect(events).toEqual([
		"acquire:org.rimecut.native-codec",
		"acquire:org.rimecut.native-gpu",
		"dispose:org.rimecut.native-codec",
	]);
});
