import { describe, expect, test } from "bun:test";
import type { CapabilityDeclaration, CapabilityProvider } from "@rimecut/api";
import {
	CapabilityMatchError,
	CapabilityRegistry,
} from "../capability-registry";

function stubProvider(
	capability: string,
	providerId: string,
	source: string = "manifest",
): CapabilityProvider {
	return {
		providerId,
		capability,
		implementation: {},
		source,
	} as unknown as CapabilityProvider;
}

describe("CapabilityRegistry.register — §5.1 rule 2 strict match", () => {
	test("accepts manifest.provides matching getProviders() with source: manifest", () => {
		const registry = new CapabilityRegistry();
		const provides: CapabilityDeclaration[] = [
			{ capability: "compute.gyro.fusion/v1" },
			{ capability: "compute.gyro.filter/v1" },
		];
		const providers: CapabilityProvider[] = [
			stubProvider("compute.gyro.fusion/v1", "org.example.gyro"),
			stubProvider("compute.gyro.filter/v1", "org.example.gyro"),
		];
		expect(() =>
			registry.register("gyro-stabilizer", provides, providers, undefined),
		).not.toThrow();
		expect(registry.has("compute.gyro.fusion/v1")).toBe(true);
		expect(registry.has("compute.gyro.filter/v1")).toBe(true);
	});

	test("throws when manifest.provides declares a capability but runtime does not", () => {
		const registry = new CapabilityRegistry();
		expect(() =>
			registry.register(
				"gyro-stabilizer",
				[{ capability: "compute.gyro.fusion/v1" }],
				[],
				undefined,
			),
		).toThrow(CapabilityMatchError);
		expect(registry.has("compute.gyro.fusion/v1")).toBe(false);
	});

	test("throws when runtime returns source: manifest for an undeclared capability", () => {
		const registry = new CapabilityRegistry();
		expect(() =>
			registry.register(
				"gyro-stabilizer",
				[],
				[stubProvider("compute.gyro.fusion/v1", "org.example.gyro")],
				undefined,
			),
		).toThrow(CapabilityMatchError);
	});

	test("rejects source: legacy-adapter entries", () => {
		const registry = new CapabilityRegistry();
		const providers = [
			stubProvider("compute.gyro.fusion/v1", "org.example.gyro", "manifest"),
			stubProvider("render.compositor.legacy/v1", "legacy", "legacy-adapter"),
		];
		expect(() =>
			registry.register(
				"gyro-stabilizer",
				[{ capability: "compute.gyro.fusion/v1" }],
				providers,
				undefined,
			),
		).toThrow(/unknown source/);
	});

	test("throws on provider entries with unknown source", () => {
		const registry = new CapabilityRegistry();
		const rogue = {
			providerId: "org.example.gyro",
			capability: "compute.gyro.fusion/v1",
			implementation: {},
			source: "runtime" as unknown as CapabilityProvider["source"],
		};
		expect(() =>
			registry.register(
				"gyro-stabilizer",
				[{ capability: "compute.gyro.fusion/v1" }],
				[rogue as CapabilityProvider],
				undefined,
			),
		).toThrow(/unknown source/);
	});

	test("throws on provider entries with non-grammar capability id", () => {
		const registry = new CapabilityRegistry();
		expect(() =>
			registry.register(
				"gyro-stabilizer",
				[{ capability: "gyro.filter/v1" }], // two segments — rejected by manifest validator too
				[stubProvider("gyro.filter/v1", "org.example.gyro")],
				undefined,
			),
		).toThrow(/non-grammar capability/);
	});
});

describe("CapabilityRegistry.resolveRequires", () => {
	test("reports requires that never got a provider", () => {
		const registry = new CapabilityRegistry();
		registry.register("tracking", undefined, undefined, [
			"compute.tracking.detect/v1",
			"compute.tracking.track/v1",
		]);
		const unresolved = registry.resolveRequires();
		expect(unresolved.get("tracking")).toEqual([
			"compute.tracking.detect/v1",
			"compute.tracking.track/v1",
		]);
	});

	test("returns empty when every requires is registered by any plugin", () => {
		const registry = new CapabilityRegistry();
		registry.register(
			"tracking-provider",
			[
				{ capability: "compute.tracking.detect/v1" },
				{ capability: "compute.tracking.track/v1" },
			],
			[
				stubProvider("compute.tracking.detect/v1", "org.example.tracker"),
				stubProvider("compute.tracking.track/v1", "org.example.tracker"),
			],
			undefined,
		);
		registry.register("tracking-framework", undefined, undefined, [
			"compute.tracking.detect/v1",
			"compute.tracking.track/v1",
		]);
		expect(registry.resolveRequires().size).toBe(0);
	});

	test("registration order does not matter — framework may load before provider", () => {
		const registry = new CapabilityRegistry();
		// Framework first.
		registry.register("tracking-framework", undefined, undefined, [
			"compute.tracking.detect/v1",
		]);
		expect(registry.resolveRequires().get("tracking-framework")).toEqual([
			"compute.tracking.detect/v1",
		]);
		// Provider registers later; resolve now succeeds.
		registry.register(
			"tracking-provider",
			[{ capability: "compute.tracking.detect/v1" }],
			[stubProvider("compute.tracking.detect/v1", "org.example.tracker")],
			undefined,
		);
		expect(registry.resolveRequires().size).toBe(0);
	});
});

describe("CapabilityRegistry unregister + clear", () => {
	test("unregister drops installed providers + recorded requires", () => {
		const registry = new CapabilityRegistry();
		registry.register(
			"gyro-basic",
			[{ capability: "compute.gyro.fusion/v1" }],
			[stubProvider("compute.gyro.fusion/v1", "org.example.gyro")],
			undefined,
		);
		registry.register("gyro-consumer", undefined, undefined, [
			"compute.gyro.fusion/v1",
		]);
		expect(registry.has("compute.gyro.fusion/v1")).toBe(true);
		expect(registry.resolveRequires().size).toBe(0);
		registry.unregister("gyro-basic");
		expect(registry.has("compute.gyro.fusion/v1")).toBe(false);
		// consumer's requires becomes unresolved once provider is gone
		expect(registry.resolveRequires().get("gyro-consumer")).toEqual([
			"compute.gyro.fusion/v1",
		]);
		registry.unregister("gyro-consumer");
		expect(registry.resolveRequires().size).toBe(0);
	});

	test("duplicate (capability, providerId) from a second plugin is skipped", () => {
		const registry = new CapabilityRegistry();
		registry.register(
			"plugin-a",
			[{ capability: "compute.gyro.fusion/v1" }],
			[stubProvider("compute.gyro.fusion/v1", "org.example.shared")],
			undefined,
		);
		registry.register(
			"plugin-b",
			[{ capability: "compute.gyro.fusion/v1" }],
			[stubProvider("compute.gyro.fusion/v1", "org.example.shared")],
			undefined,
		);
		const entries = registry.getProviders("compute.gyro.fusion/v1");
		expect(entries).toHaveLength(1);
		expect(entries[0].ownerPluginId).toBe("plugin-a");
	});

	test("clear wipes everything", () => {
		const registry = new CapabilityRegistry();
		registry.register(
			"plugin",
			[{ capability: "compute.gyro.fusion/v1" }],
			[stubProvider("compute.gyro.fusion/v1", "org.example.gyro")],
			["compute.gyro.filter/v1"],
		);
		expect(registry.has("compute.gyro.fusion/v1")).toBe(true);
		registry.clear();
		expect(registry.has("compute.gyro.fusion/v1")).toBe(false);
		expect(registry.resolveRequires().size).toBe(0);
	});
});

describe("CapabilityRegistry.resolveProviderSet — §5.1 Provider 组合约束", () => {
	test("returns kind: resolved when every capability has a registered provider", () => {
		const registry = new CapabilityRegistry();
		registry.register(
			"apple-runtime",
			[
				{ capability: "runtime.media.codec/v1" },
				{ capability: "runtime.gpu.device/v1" },
			],
			[
				stubProvider("runtime.media.codec/v1", "org.rimecut.native-apple"),
				stubProvider("runtime.gpu.device/v1", "org.rimecut.native-apple"),
			],
			undefined,
		);
		const resolution = registry.resolveProviderSet({
			capabilities: ["runtime.media.codec/v1", "runtime.gpu.device/v1"],
		});
		expect(resolution.kind).toBe("resolved");
		expect(
			resolution.selections.get("runtime.media.codec/v1")?.providerId,
		).toBe("org.rimecut.native-apple");
		expect(resolution.selections.get("runtime.gpu.device/v1")?.providerId).toBe(
			"org.rimecut.native-apple",
		);
	});

	test("preferred providerId wins over first-registered", () => {
		const registry = new CapabilityRegistry();
		registry.register(
			"apple",
			[{ capability: "runtime.media.codec/v1" }],
			[stubProvider("runtime.media.codec/v1", "org.rimecut.native-apple")],
			undefined,
		);
		registry.register(
			"windows",
			[{ capability: "runtime.media.codec/v1" }],
			[stubProvider("runtime.media.codec/v1", "org.rimecut.native-windows")],
			undefined,
		);
		const resolution = registry.resolveProviderSet({
			capabilities: ["runtime.media.codec/v1"],
			preferred: { "runtime.media.codec/v1": "org.rimecut.native-windows" },
		});
		expect(resolution.kind).toBe("resolved");
		expect(
			resolution.selections.get("runtime.media.codec/v1")?.providerId,
		).toBe("org.rimecut.native-windows");
	});

	test("falls back atomically to webWasmFallback when any capability is missing", () => {
		const registry = new CapabilityRegistry();
		registry.register(
			"apple",
			[{ capability: "runtime.media.codec/v1" }],
			[stubProvider("runtime.media.codec/v1", "org.rimecut.native-apple")],
			undefined,
		);
		const webGpuStub = {
			capability: "runtime.gpu.device/v1",
			providerId: "org.rimecut.web-gpu",
			ownerPluginId: "web-defaults",
			provider: stubProvider("runtime.gpu.device/v1", "org.rimecut.web-gpu"),
		};
		const webCodecStub = {
			capability: "runtime.media.codec/v1",
			providerId: "org.rimecut.web-codec",
			ownerPluginId: "web-defaults",
			provider: stubProvider("runtime.media.codec/v1", "org.rimecut.web-codec"),
		};
		const resolution = registry.resolveProviderSet({
			capabilities: ["runtime.media.codec/v1", "runtime.gpu.device/v1"],
			webWasmFallback: {
				"runtime.media.codec/v1": webCodecStub,
				"runtime.gpu.device/v1": webGpuStub,
			},
		});
		expect(resolution.kind).toBe("fallback");
		if (resolution.kind !== "fallback") return;
		expect(resolution.missing).toEqual(["runtime.gpu.device/v1"]);
		expect(resolution.selections.get("runtime.gpu.device/v1")?.providerId).toBe(
			"org.rimecut.web-gpu",
		);
		expect(
			resolution.selections.get("runtime.media.codec/v1")?.providerId,
		).toBe("org.rimecut.web-codec");
	});

	test("returns kind: unresolved when webWasmFallback is absent and any capability is missing", () => {
		const registry = new CapabilityRegistry();
		const resolution = registry.resolveProviderSet({
			capabilities: ["runtime.media.codec/v1"],
		});
		expect(resolution.kind).toBe("unresolved");
		if (resolution.kind !== "unresolved") return;
		expect(resolution.missing).toEqual(["runtime.media.codec/v1"]);
		expect(resolution.selections.size).toBe(0);
	});

	test("returns kind: unresolved when webWasmFallback lacks an entry for a missing capability", () => {
		const registry = new CapabilityRegistry();
		const resolution = registry.resolveProviderSet({
			capabilities: ["runtime.media.codec/v1", "runtime.gpu.device/v1"],
			webWasmFallback: {
				"runtime.media.codec/v1": undefined,
			},
		});
		expect(resolution.kind).toBe("unresolved");
	});

	test("a missing explicit pin is not replaced by the first registered provider", () => {
		const registry = new CapabilityRegistry();
		registry.register(
			"other",
			[{ capability: "runtime.media.codec/v1" }],
			[stubProvider("runtime.media.codec/v1", "com.example.other")],
			undefined,
		);
		const result = registry.resolveProviderSet({
			capabilities: ["runtime.media.codec/v1"],
			preferred: { "runtime.media.codec/v1": "com.example.uninstalled" },
		});
		expect(result.kind).toBe("unresolved");
		if (result.kind !== "unresolved") return;
		expect(result.missing).toEqual(["runtime.media.codec/v1"]);
		expect(result.selections.has("runtime.media.codec/v1")).toBe(false);
	});

	test("partial fallback never combines a native codec with a public GPU", () => {
		const registry = new CapabilityRegistry();
		registry.register(
			"native",
			[{ capability: "runtime.media.codec/v1" }],
			[stubProvider("runtime.media.codec/v1", "org.rimecut.native-windows")],
			undefined,
		);
		const result = registry.resolveProviderSet({
			capabilities: ["runtime.media.codec/v1", "runtime.gpu.device/v1"],
			webWasmFallback: {
				"runtime.gpu.device/v1": {
					capability: "runtime.gpu.device/v1",
					providerId: "org.rimecut.web-gpu",
					ownerPluginId: "web",
					provider: stubProvider(
						"runtime.gpu.device/v1",
						"org.rimecut.web-gpu",
					),
				},
			},
		});
		expect(result.kind).toBe("unresolved");
	});
});

describe("CapabilityRegistry.listCapabilities — provider selection UI", () => {
	test("lists capability ids and providers in deterministic order", () => {
		const registry = new CapabilityRegistry();
		registry.register(
			"provider-z",
			[{ capability: "compute.tracking.track/v1" }],
			[stubProvider("compute.tracking.track/v1", "org.example.tracker-z")],
			undefined,
		);
		registry.register(
			"provider-a",
			[
				{ capability: "compute.gyro.fusion/v1" },
				{ capability: "compute.tracking.track/v1" },
			],
			[
				stubProvider("compute.gyro.fusion/v1", "org.example.gyro"),
				stubProvider("compute.tracking.track/v1", "org.example.tracker-a"),
			],
			undefined,
		);

		expect(registry.listCapabilities()).toEqual([
			{
				capability: "compute.gyro.fusion/v1",
				providers: ["org.example.gyro"],
			},
			{
				capability: "compute.tracking.track/v1",
				providers: ["org.example.tracker-a", "org.example.tracker-z"],
			},
		]);
	});
});

test("includes required capabilities with no providers for unavailable-state UI", () => {
	const registry = new CapabilityRegistry();
	registry.register("tracking-framework", undefined, undefined, [
		"compute.tracking.detect/v1",
	]);
	expect(registry.listCapabilities()).toEqual([
		{
			capability: "compute.tracking.detect/v1",
			providers: [],
		},
	]);
});

test("method IDs have one owner per capability and become available on unload", () => {
	const registry = new CapabilityRegistry();
	const capability = "compute.gyro.fusion/v1";
	const install = (id: string, ownedMethodIds: string[]) =>
		registry.register(
			id,
			[{ capability }],
			[{ ...stubProvider(capability, id), ownedMethodIds }],
			[],
		);
	install("org.test.base", ["gyro"]);
	install("org.test.vendor", ["vendor.filter"]); // may delegate the baseline
	expect(() => install("org.test.other", ["gyro"])).toThrow("duplicate method");
	expect(registry.get(capability, "org.test.other")).toBeUndefined();
	registry.unregister("org.test.base");
	install("org.test.other", ["gyro"]);
	expect(registry.get(capability, "org.test.other")).toBeDefined();
});
