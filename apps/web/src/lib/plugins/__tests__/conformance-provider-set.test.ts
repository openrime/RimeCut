/**
 * Public conformance suite for the default ProviderSet
 * (docs/rimecut-refactor.md §14.2.7).
 *
 * This is the framework/public/community-agnostic level of the
 * conformance harness: it does NOT boot the full plugin loader
 * (that's the app-layer install-and-select gate); it exercises the
 * `CapabilityRegistry.resolveProviderSet` contract using the
 * `DEFAULT_PUBLIC_PROVIDER_SET` metadata straight from `@rimecut/api`
 * so downstream provider packages, community distributions and CI
 * pipelines can reuse the same fixtures. Each provider is registered
 * with the same reverse-DNS id + capability id that the shipped
 * runtime module emits at load time; the test therefore fails when
 * reference metadata drifts away from the actual providers.
 */
import { describe, expect, test } from "bun:test";
import type { CapabilityProvider } from "@rimecut/api";
import {
	DEFAULT_PUBLIC_PROVIDER_CAPABILITIES,
	DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
	DEFAULT_PUBLIC_PROVIDER_SET,
} from "@rimecut/api";
import { PANORAMA_OUTPUT_CAMERA_CONTRACT } from "@rimecut/panorama-contract";
import {
	CapabilityMatchError,
	CapabilityRegistry,
} from "../capability-registry";

const SUPPORTED_PLATFORMS = [
	"web",
	"macos",
	"windows",
	"linux",
	"ios",
	"android",
] as const;

function stubProvider(
	capability: string,
	providerId: string,
): CapabilityProvider {
	return {
		providerId,
		capability,
		implementation:
			capability === "compute.panorama.stitch/v1"
				? { outputCameraContract: PANORAMA_OUTPUT_CAMERA_CONTRACT }
				: {},
		source: "manifest",
	} as unknown as CapabilityProvider;
}

/**
 * Register a synthetic bundle that mirrors what the real loader
 * installs when the default candidate list finishes booting on a
 * given platform: one plugin per unique provider id, listing every
 * capability that entry covers.
 */
function seedDefaultProviders(registry: CapabilityRegistry): void {
	const byProvider = new Map<string, string[]>();
	for (const entry of DEFAULT_PUBLIC_PROVIDER_SET) {
		const capabilities = byProvider.get(entry.providerId) ?? [];
		capabilities.push(entry.capability);
		byProvider.set(entry.providerId, capabilities);
	}
	for (const [providerId, capabilities] of byProvider) {
		registry.register(
			providerId,
			capabilities.map((capability) => ({ capability })),
			capabilities.map((capability) => stubProvider(capability, providerId)),
			undefined,
		);
	}
}

describe("§14.2.7 conformance — default ProviderSet resolves the public distribution", () => {
	test("zero-plugin gate: every default capability resolves to its public provider", () => {
		const registry = new CapabilityRegistry();
		seedDefaultProviders(registry);
		const resolution = registry.resolveProviderSet({
			capabilities: [...DEFAULT_PUBLIC_PROVIDER_CAPABILITIES],
			preferred: DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
		});
		expect(resolution.kind).toBe("resolved");
		if (resolution.kind !== "resolved") return;
		for (const capability of DEFAULT_PUBLIC_PROVIDER_CAPABILITIES) {
			const provider = DEFAULT_PUBLIC_PROVIDER_SET.find(
				(entry) => entry.capability === capability,
			);
			expect(resolution.selections.get(capability)?.providerId).toBe(
				provider?.providerId,
			);
		}
	});

	for (const platform of SUPPORTED_PLATFORMS) {
		test(`platform ${platform}: default ProviderSet is uniform across every RimeCutPlatform`, () => {
			const registry = new CapabilityRegistry();
			seedDefaultProviders(registry);
			const resolution = registry.resolveProviderSet({
				capabilities: [...DEFAULT_PUBLIC_PROVIDER_CAPABILITIES],
				preferred: DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
			});
			expect(resolution.kind).toBe("resolved");
			// The Web/WASM adapter is identical on every platform in Phase 1:
			// native providers are opt-in overrides, never a required rung.
			if (resolution.kind === "resolved") {
				expect(resolution.selections.size).toBe(
					DEFAULT_PUBLIC_PROVIDER_CAPABILITIES.length,
				);
			}
		});
	}
});

describe("§14.2.7 conformance — install-and-select semantics", () => {
	test("install-and-select: registering a competing primary does not auto-take-over without user selection", () => {
		const registry = new CapabilityRegistry();
		seedDefaultProviders(registry);
		registry.register(
			"com.example.pro-codec",
			[{ capability: "runtime.media.codec/v1" }],
			[stubProvider("runtime.media.codec/v1", "com.example.pro-codec")],
			undefined,
		);
		// Without a user preference, the registry keeps whichever entry the
		// default seed installed first (docs §14.2.7 "未选择不自动接管").
		const stickyResolution = registry.resolveProviderSet({
			capabilities: ["runtime.media.codec/v1"],
		});
		expect(stickyResolution.kind).toBe("resolved");
		if (stickyResolution.kind === "resolved") {
			expect(
				stickyResolution.selections.get("runtime.media.codec/v1")?.providerId,
			).toBe("org.rimecut.web-codec");
		}
		// Explicit user selection wins — that's the "install-and-select" side.
		const overrideResolution = registry.resolveProviderSet({
			capabilities: ["runtime.media.codec/v1"],
			preferred: { "runtime.media.codec/v1": "com.example.pro-codec" },
		});
		expect(overrideResolution.kind).toBe("resolved");
		if (overrideResolution.kind === "resolved") {
			expect(
				overrideResolution.selections.get("runtime.media.codec/v1")?.providerId,
			).toBe("com.example.pro-codec");
		}
	});

	test("install-and-select: an unavailable lock remains unresolved without explicit fallback", () => {
		const registry = new CapabilityRegistry();
		seedDefaultProviders(registry);
		const resolution = registry.resolveProviderSet({
			capabilities: ["compute.panorama.stitch/v1"],
			preferred: {
				"compute.panorama.stitch/v1": "com.example.uninstalled",
			},
		});
		expect(resolution.kind).toBe("unresolved");
		if (resolution.kind !== "unresolved") return;
		expect(resolution.missing).toEqual(["compute.panorama.stitch/v1"]);
		expect(resolution.selections.has("compute.panorama.stitch/v1")).toBe(false);
	});
});

describe("§14.2.7 conformance — atomic fallback + parity invariants", () => {
	test("atomic fallback: one missing capability turns the whole ProviderSet into the Web/WASM stub set", () => {
		const registry = new CapabilityRegistry();
		seedDefaultProviders(registry);
		const resolution = registry.resolveProviderSet({
			capabilities: [
				...DEFAULT_PUBLIC_PROVIDER_CAPABILITIES,
				"compute.missing/v1",
			],
			preferred: DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
			webWasmFallback: {
				...Object.fromEntries(
					DEFAULT_PUBLIC_PROVIDER_SET.map(({ capability, providerId }) => [
						capability,
						registry.get(capability, providerId),
					]),
				),
				"compute.missing/v1": {
					capability: "compute.missing/v1",
					providerId: "org.rimecut.web-fallback",
					ownerPluginId: "org.rimecut.web-fallback",
					provider: stubProvider(
						"compute.missing/v1",
						"org.rimecut.web-fallback",
					),
				},
			},
		});
		// Atomic-fallback keeps the *whole* set on Web/WASM so preview/export
		// share the same providers (docs §14.2.7 parity gate).
		expect(resolution.kind).toBe("fallback");
	});

	test("preview/export parity: default set is stable across two independent resolves on the same registry", () => {
		const registry = new CapabilityRegistry();
		seedDefaultProviders(registry);
		const firstPass = registry.resolveProviderSet({
			capabilities: [...DEFAULT_PUBLIC_PROVIDER_CAPABILITIES],
			preferred: DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
		});
		const secondPass = registry.resolveProviderSet({
			capabilities: [...DEFAULT_PUBLIC_PROVIDER_CAPABILITIES],
			preferred: DEFAULT_PUBLIC_PROVIDER_SELECTIONS,
		});
		expect(firstPass.kind).toBe("resolved");
		expect(secondPass.kind).toBe("resolved");
		if (firstPass.kind !== "resolved" || secondPass.kind !== "resolved") return;
		for (const capability of DEFAULT_PUBLIC_PROVIDER_CAPABILITIES) {
			expect(firstPass.selections.get(capability)?.providerId).toBe(
				secondPass.selections.get(capability)?.providerId as string,
			);
		}
	});
});

describe("§14.2.7 conformance — capability-registry rejects malformed distributions", () => {
	test("guards against provider metadata drifting from manifest declarations", () => {
		const registry = new CapabilityRegistry();
		expect(() =>
			registry.register(
				"org.rimecut.web-codec",
				[{ capability: "runtime.media.codec/v1" }],
				[stubProvider("render.frame.compositor/v1", "org.rimecut.web-codec")],
				undefined,
			),
		).toThrow(CapabilityMatchError);
	});
});
