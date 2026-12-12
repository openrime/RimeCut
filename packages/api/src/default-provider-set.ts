/**
 * `DEFAULT_PUBLIC_PROVIDER_SET` — authoritative public reference set of
 * capability providers shipped by the open-source RimeCut distribution
 * (docs/rimecut-refactor.md §5.1 “Provider 组合约束”, §14.2.6).
 *
 * Every entry pins a capability id → reverse-DNS provider id and uses
 * `priority: "fallback"` so the resolver still prefers any higher-
 * priority provider (native codec, adaptive stitch, YOLOv8n tracker,
 * extended telemetry parsers, ...) contributed by premium or platform plugins. The
 * loader synthesises a matching `CapabilityProvider` for each candidate
 * in `PLUGIN_CANDIDATES` / `STATIC_CANDIDATES`, so the ids referenced
 * here are the ones the framework installs at runtime.
 *
 * The set intentionally covers only vendor-neutral compute/runtime
 * capabilities; content plugins (`plugin-map-view`, `plugin-panorama`
 * framework, `plugin-gyro-stabilizer` framework, `plugin-tracking`
 * framework) declare their own manifests but do not participate in the
 * provider selection lockfile.
 */

export interface DefaultProviderEntry {
	/** Capability id, e.g. `runtime.media.codec/v1`. */
	readonly capability: string;
	/** Reverse-DNS provider id installed by a public workspace package. */
	readonly providerId: string;
	/**
	 * Priority hint written into the ProviderSet. The resolver still allows
	 * higher-priority optional or platform providers unless the project has
	 * locked a specific provider id.
	 */
	readonly priority: "primary" | "fallback";
	/** Human-readable rationale surfaced by tooling and docs. */
	readonly rationale: string;
}

export const DEFAULT_PUBLIC_PROVIDER_SET: readonly DefaultProviderEntry[] = [
	{
		capability: "runtime.media.codec/v1",
		providerId: "org.rimecut.web-codec",
		priority: "fallback",
		rationale:
			"WebCodecs cross-platform codec + GPU fallback shipped by @rimecut/provider-web-codec (docs §14.2.3).",
	},
	{
		capability: "runtime.gpu.device/v1",
		providerId: "org.rimecut.web-gpu",
		priority: "fallback",
		rationale:
			"Public GPU device pairing for the web codec baseline; shares the gpuBinding compatibility tag with org.rimecut.web-codec (#16 decision 1.1).",
	},
	{
		capability: "runtime.nn.inference/v1",
		providerId: "org.rimecut.rimeflow-webonnx-base",
		priority: "fallback",
		rationale:
			"WebGPU + onnxruntime-web fallback shared by public rimeflow neural-network operators.",
	},
	{
		capability: "runtime.nn.inference/v2",
		providerId: "org.rimecut.rimeflow-webonnx-base",
		priority: "fallback",
		rationale:
			"WASM CPU named-tensor executor shared by public two-stage rimeflow models.",
	},
	{
		capability: "compute.gyro.fusion/v1",
		providerId: "org.rimecut.gyro",
		priority: "fallback",
		rationale:
			"Official IMU/quaternion fusion shipped by @rimecut/provider-gyro (docs §5.1, §14.1.4).",
	},
	{
		capability: "compute.gyro.filter/v1",
		providerId: "org.rimecut.gyro",
		priority: "fallback",
		rationale:
			"Official smoothing filters shipped by @rimecut/provider-gyro (docs §5.1, §14.1.4).",
	},
	{
		capability: "compute.panorama.stitch/v1",
		providerId: "org.rimecut.panorama-direct",
		priority: "fallback",
		rationale:
			"Direct fisheye stitch shipped by @rimecut/provider-panorama-direct (docs §5.1, §14.1.3).",
	},
	{
		capability: "compute.tracking.track/v1",
		providerId: "org.rimecut.tracking",
		priority: "fallback",
		rationale:
			"Official Lucas–Kanade tracking shipped by @rimecut/provider-tracking (docs §5.1, §14.1.5).",
	},
];

/**
 * Convenience lookup for profile-level pins. Pure-software `compute.*`
 * capabilities are intentionally omitted: their public providers ship as
 * `priority: "fallback"` and a higher-priority optional provider (premium
 * RIMV/Rimeflow gyro, tracking, panorama stitch, ...) must win automatic
 * resolution when installed. Projects can still pin the public provider.
 *
 * Runtime-backend capabilities (codec, NN inference) keep their pins because
 * routing between web and native backends is preference-driven at the
 * dedicated router level (`CodecBackendRouter`, RIMECUT_CODEC preference),
 * and the pin here mirrors the "Auto = public" convention in the settings UI.
 */
const COMPUTE_ONLY_FALLBACK_CAPABILITIES: Record<string, true> = {
	"compute.panorama.stitch/v1": true,
	"compute.gyro.fusion/v1": true,
	"compute.gyro.filter/v1": true,
	"compute.tracking.track/v1": true,
};

export const DEFAULT_PUBLIC_PROVIDER_SELECTIONS: Readonly<
	Record<string, string>
> = Object.freeze(
	Object.fromEntries(
		DEFAULT_PUBLIC_PROVIDER_SET.filter(
			({ capability }) => !COMPUTE_ONLY_FALLBACK_CAPABILITIES[capability],
		).map(({ capability, providerId }) => [capability, providerId]),
	),
);

/**
 * List of every capability id covered by the default set. Useful for
 * gate scripts that assert the zero-plugin distribution can satisfy
 * these ids without any external plugin.
 */
export const DEFAULT_PUBLIC_PROVIDER_CAPABILITIES: readonly string[] =
	DEFAULT_PUBLIC_PROVIDER_SET.map((entry) => entry.capability);
