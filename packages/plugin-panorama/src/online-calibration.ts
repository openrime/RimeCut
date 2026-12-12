import type { OnlineCalibrationUiState } from "@rimecut/api";

/** Minimal availability shape exposed by `PluginEditorAPI.onlineCalibration`. */
export interface OnlineCalibrationAvailability {
	readonly enabled: boolean;
	readonly reason?: string;
}

/**
 * Stable availability codes owned by the host service. Unknown/future codes
 * fall back to a generic explanation instead of leaking an untranslated key.
 */
export const ONLINE_CALIBRATION_UNAVAILABLE_REASONS = [
	"playing",
	"no-project",
	"no-element",
	"not-video",
	"no-media",
	"missing-source-calibration",
	"provider-unavailable",
	"unsupported-source-format",
	"busy",
] as const;

export type OnlineCalibrationUnavailableReason =
	(typeof ONLINE_CALIBRATION_UNAVAILABLE_REASONS)[number];

export type OnlineCalibrationReason =
	| OnlineCalibrationUnavailableReason
	| "unknown";

const ACTIVE_STATUSES: ReadonlySet<OnlineCalibrationUiState["status"]> =
	new Set(["running", "applying", "restoring", "stopping"]);

export function isOnlineCalibrationActiveStatus(
	status: OnlineCalibrationUiState["status"],
): boolean {
	return ACTIVE_STATUSES.has(status);
}

export function normalizeOnlineCalibrationReason(
	reason: string | undefined,
): OnlineCalibrationReason {
	return (ONLINE_CALIBRATION_UNAVAILABLE_REASONS as readonly string[]).includes(
		reason ?? "",
	)
		? (reason as OnlineCalibrationUnavailableReason)
		: "unknown";
}

export function onlineCalibrationReasonKey(reason: string | undefined): string {
	return `plugin.panorama.online_calibration.reason.${normalizeOnlineCalibrationReason(reason)}`;
}

export function onlineCalibrationStatusKey(
	status: OnlineCalibrationUiState["status"],
): string {
	return `plugin.panorama.online_calibration.status.${status}`;
}

export interface OnlineCalibrationView {
	readonly status: OnlineCalibrationUiState["status"];
	readonly statusKey: string;
	readonly isActive: boolean;
	readonly progressPercent: number;
	readonly canStart: boolean;
	readonly canCancel: boolean;
	readonly canReset: boolean;
	readonly showAvailabilityReason: boolean;
	readonly availabilityReasonKey?: string;
}

/**
 * Project the host state onto the media target this panel currently renders.
 *
 * The service owns one state for the whole editor, but a terminal state only
 * describes the media it was produced for. After switching elements or media,
 * that result must not be presented as if it belonged to the new target, so
 * any terminal state for another media is shown as idle. Active states stay
 * visible: they describe a real in-flight task that still owns the editor
 * operation lock and may still be cancelled from here.
 */
export function projectOnlineCalibrationState(
	state: OnlineCalibrationUiState,
	mediaId: string | undefined,
): OnlineCalibrationUiState {
	if (state.status === "idle") return state;
	if (isOnlineCalibrationActiveStatus(state.status)) return state;
	if (mediaId !== undefined && state.mediaId === mediaId) return state;
	return { status: "idle", progress: 0 };
}

/**
 * Pure UI policy for the optional calibration section.
 *
 * Availability is re-read from the host service, so actions stay gated by the
 * same prerequisites the service enforces at its call boundary. The UI never
 * decides that calibration is possible from element metadata alone.
 * `hasOnlineCalibration` must be the persisted result of the current media;
 * reset eligibility is never inferred from a remembered `success` status.
 * Technical errors/messages remain in host diagnostics, not in the UI view.
 */
export function deriveOnlineCalibrationView({
	state,
	mediaId,
	availability,
	hasOnlineCalibration,
}: {
	state: OnlineCalibrationUiState;
	mediaId: string | undefined;
	availability: OnlineCalibrationAvailability;
	hasOnlineCalibration: boolean;
}): OnlineCalibrationView {
	const current = projectOnlineCalibrationState(state, mediaId);
	const isActive = isOnlineCalibrationActiveStatus(current.status);
	const blockedByBusy = !availability.enabled && availability.reason === "busy";
	return {
		status: current.status,
		statusKey: onlineCalibrationStatusKey(current.status),
		isActive,
		progressPercent: Math.round(
			Math.max(0, Math.min(1, current.progress)) * 100,
		),
		canStart: availability.enabled && !isActive,
		// Cancellation is the only action allowed while the service owns the
		// editor-operation lock; the host UI opts this button out separately.
		canCancel:
			current.status === "running" ||
			current.status === "applying" ||
			current.status === "restoring",
		canReset: hasOnlineCalibration && !isActive && !blockedByBusy,
		showAvailabilityReason: !availability.enabled && !isActive,
		...(availability.enabled
			? {}
			: {
					availabilityReasonKey: onlineCalibrationReasonKey(
						availability.reason,
					),
				}),
	};
}

export interface OnlineCalibrationStartService {
	getAvailability(elementId: string): OnlineCalibrationAvailability;
	start(elementId: string): Promise<void>;
}

/**
 * Start through a fresh availability read at the call boundary. A stale
 * disabled button is not the only guard: the host service independently
 * resolves project/scene/media/source calibration/provider/busy before doing
 * any work, and this pre-check makes the same failure surface as localized UI
 * feedback when the panel became stale between renders.
 */
export async function startOnlineCalibration(
	service: OnlineCalibrationStartService,
	elementId: string,
): Promise<
	| { readonly started: true }
	| { readonly started: false; readonly reason: string }
> {
	const availability = service.getAvailability(elementId);
	if (!availability.enabled) {
		return {
			started: false,
			reason: normalizeOnlineCalibrationReason(availability.reason),
		};
	}
	await service.start(elementId);
	return { started: true };
}

export interface OnlineCalibrationResetService {
	reset(mediaId: string): Promise<void>;
}

/**
 * Reset needs only a media target and no competing editor-operation lease.
 * It intentionally stays available for an invalid/missing source calibration,
 * because removing a persisted online result is the recovery path.
 */
export async function resetOnlineCalibration(
	service: OnlineCalibrationResetService,
	mediaId: string | undefined,
	availability: OnlineCalibrationAvailability,
): Promise<
	{ readonly reset: true } | { readonly reset: false; readonly reason: string }
> {
	if (!mediaId) return { reset: false, reason: "no-media" };
	if (!availability.enabled && availability.reason === "busy")
		return { reset: false, reason: "busy" };
	await service.reset(mediaId);
	return { reset: true };
}
