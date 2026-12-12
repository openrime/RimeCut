import type { CapabilityLookup } from "@rimecut/api";
import type { GaugeChannel } from "@rimecut/media-telemetry";

/**
 * Capability seam for extended telemetry channels (design doc §5.1):
 * premium providers supply private-format channels (rimv `Rime` power
 * etc.) for an asset. The host derives public baseline channels; the
 * provider only supplements. On channel-id collision the provider wins
 * (the private format is authoritative for its own fields).
 *
 * Declaration merging lives here (app layer) rather than in either
 * package: the capability's implementation type references
 * `GaugeChannel` from `@rimecut/media-telemetry`, and neither package
 * may depend on the other (AGENTS.md dependency direction). Precedent:
 * gyro/panorama/tracking contracts merge from their contract packages.
 */
export interface TelemetryChannelProvider {
	getChannels(assetId: string): Promise<readonly GaugeChannel[]>;
}

declare module "@rimecut/api" {
	interface CapabilityMap {
		"media.telemetry.channels/v1": TelemetryChannelProvider;
	}
}

export const TELEMETRY_CHANNELS_CAPABILITY = "media.telemetry.channels/v1";

/**
 * Look up the registered telemetry channel provider, if any. Returns
 * undefined in zero-plugin public builds — the design's required
 * baseline.
 */
export function getTelemetryChannelProvider({
	capabilities,
}: {
	capabilities: CapabilityLookup | undefined;
}): TelemetryChannelProvider | undefined {
	return capabilities?.get(TELEMETRY_CHANNELS_CAPABILITY);
}
