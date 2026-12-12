import type {
	TrackingMethod,
	TrackingMethodConfig,
} from "@rimecut/tracking-contract";

/**
 * Completes method initialization only while the owning effect is current.
 * StrictMode can cancel an effect before an async provider finishes.
 */
export async function initializeTrackingMethod(
	method: TrackingMethod,
	config: TrackingMethodConfig,
	isCanceled: () => boolean,
): Promise<TrackingMethod | null> {
	await method.init(config);
	if (!isCanceled()) return method;
	method.dispose();
	return null;
}
