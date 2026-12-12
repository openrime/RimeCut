import { TRACKING_ALGORITHMS } from "@rimecut/provider-tracking";
import { YOLO_TRACKING_ALGORITHMS } from "@rimecut/provider-tracking-yolov8n";

/** Vendor-declared algorithm ownership, independent of host construction. */
const trackingAlgorithmProviders: Readonly<Record<string, string | undefined>> =
	Object.fromEntries(
		[...TRACKING_ALGORITHMS, ...YOLO_TRACKING_ALGORITHMS].flatMap((entry) =>
			entry.algorithms.map((algorithm) => [algorithm, entry.providerId]),
		),
	);

/** Public tracking routing contract shared by native and Web workers. */
export function resolveTrackingProviderId(
	algorithm: string,
): string | undefined {
	return trackingAlgorithmProviders[algorithm];
}
