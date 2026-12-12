import type {
	ProviderAcquireContext,
	RuntimeProviderFactory,
} from "@rimecut/api/headless/host";
import { createTrackingProviderFactory } from "@rimecut/provider-tracking";
import { getYoloCapabilityProviders } from "@rimecut/provider-tracking-yolov8n";

function yoloProviderFactory(
	providerId: string,
	capability: string,
	createImplementation: () => unknown,
): RuntimeProviderFactory {
	const descriptor = {
		providerId,
		capability,
		capabilityVersion: "v1",
		priority: "fallback" as const,
		platforms: ["web", "windows", "macos", "linux", "ios", "android"] as const,
	};
	return {
		descriptor,
		async acquire(_context: ProviderAcquireContext) {
			const implementation = createImplementation();
			const disposable = implementation as { dispose?: () => void };
			return {
				descriptor,
				implementation,
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {
					disposable.dispose?.();
				},
			};
		},
	};
}

/** Real tracking factories shared by public host and native Worker lease bridge.
 * Each acquire creates a fresh implementation, never a process-wide tracker.
 */
export function createWorkerTrackingProviderFactories(): readonly RuntimeProviderFactory[] {
	return [
		createTrackingProviderFactory(),
		...getYoloCapabilityProviders().map((provider) =>
			yoloProviderFactory(provider.providerId, provider.capability, () => {
				const fresh = getYoloCapabilityProviders().find(
					(candidate) =>
						candidate.providerId === provider.providerId &&
						candidate.capability === provider.capability,
				);
				if (!fresh) {
					throw new Error(
						`YOLO provider implementation missing: ${provider.capability}`,
					);
				}
				return fresh.implementation;
			}),
		),
	];
}
