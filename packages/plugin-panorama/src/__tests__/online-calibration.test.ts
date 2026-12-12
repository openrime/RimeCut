import { describe, expect, test } from "bun:test";
import type { OnlineCalibrationUiState } from "@rimecut/api";
import {
	ONLINE_CALIBRATION_UNAVAILABLE_REASONS,
	deriveOnlineCalibrationView,
	isOnlineCalibrationActiveStatus,
	normalizeOnlineCalibrationReason,
	onlineCalibrationReasonKey,
	onlineCalibrationStatusKey,
	resetOnlineCalibration,
	startOnlineCalibration,
} from "../online-calibration";

const ALL_STATUSES: OnlineCalibrationUiState["status"][] = [
	"idle",
	"running",
	"applying",
	"restoring",
	"stopping",
	"success",
	"diagnostic",
	"failed",
	"cancelled",
	"reset",
];

function state(
	overrides: Partial<OnlineCalibrationUiState> = {},
): OnlineCalibrationUiState {
	return { status: "idle", progress: 0, ...overrides };
}

describe("online calibration feedback model", () => {
	test("maps every host status to a localized key", () => {
		for (const status of ALL_STATUSES) {
			expect(onlineCalibrationStatusKey(status)).toBe(
				`plugin.panorama.online_calibration.status.${status}`,
			);
		}
	});

	test("treats only task-owning statuses as active", () => {
		expect(ALL_STATUSES.filter(isOnlineCalibrationActiveStatus)).toEqual([
			"running",
			"applying",
			"restoring",
			"stopping",
		]);
	});

	test("maps every stable availability code and rejects unknown codes", () => {
		for (const reason of ONLINE_CALIBRATION_UNAVAILABLE_REASONS) {
			expect(normalizeOnlineCalibrationReason(reason)).toBe(reason);
			expect(onlineCalibrationReasonKey(reason)).toBe(
				`plugin.panorama.online_calibration.reason.${reason}`,
			);
		}
		expect(normalizeOnlineCalibrationReason("future-code")).toBe("unknown");
		expect(onlineCalibrationReasonKey(undefined)).toBe(
			"plugin.panorama.online_calibration.reason.unknown",
		);
	});

	test("enables start only for host-confirmed availability", () => {
		const enabled = deriveOnlineCalibrationView({
			state: state(),
			mediaId: "media",
			availability: { enabled: true },
			hasOnlineCalibration: false,
		});
		expect(enabled).toMatchObject({
			statusKey: "plugin.panorama.online_calibration.status.idle",
			canStart: true,
			canCancel: false,
			canReset: false,
			showAvailabilityReason: false,
			isActive: false,
		});
		expect(enabled.availabilityReasonKey).toBeUndefined();

		const unavailable = deriveOnlineCalibrationView({
			state: state(),
			mediaId: "media",
			availability: {
				enabled: false,
				reason: "missing-source-calibration",
			},
			hasOnlineCalibration: false,
		});
		expect(unavailable).toMatchObject({
			canStart: false,
			showAvailabilityReason: true,
			availabilityReasonKey:
				"plugin.panorama.online_calibration.reason.missing-source-calibration",
		});
	});

	test("reports progress and allows cancellation while the task owns the lock", () => {
		const view = deriveOnlineCalibrationView({
			state: state({ status: "running", progress: 0.426, mediaId: "media" }),
			mediaId: "media",
			availability: { enabled: false, reason: "busy" },
			hasOnlineCalibration: true,
		});
		expect(view).toMatchObject({
			isActive: true,
			progressPercent: 43,
			canStart: false,
			canCancel: true,
			canReset: false,
			showAvailabilityReason: false,
		});
	});

	test("does not offer cancel once cancellation has been requested", () => {
		const view = deriveOnlineCalibrationView({
			state: state({ status: "stopping", progress: 1 }),
			mediaId: "media",
			availability: { enabled: false, reason: "busy" },
			hasOnlineCalibration: false,
		});
		expect(view.canCancel).toBe(false);
		expect(view.isActive).toBe(true);
	});

	test("shows the failure outcome and prerequisite without exposing technical errors", () => {
		const view = deriveOnlineCalibrationView({
			state: state({
				status: "failed",
				progress: 1,
				mediaId: "media",
				error: "provider failed",
			}),
			mediaId: "media",
			availability: { enabled: false, reason: "provider-unavailable" },
			hasOnlineCalibration: false,
		});
		expect(view).not.toHaveProperty("detail");
		expect(view.statusKey).toBe(
			"plugin.panorama.online_calibration.status.failed",
		);
		expect(view.availabilityReasonKey).toBe(
			"plugin.panorama.online_calibration.reason.provider-unavailable",
		);
	});

	test("keeps reset available for an existing result outside an active task", () => {
		const view = deriveOnlineCalibrationView({
			state: state({ status: "success", progress: 1, mediaId: "media" }),
			mediaId: "media",
			availability: { enabled: false, reason: "missing-source-calibration" },
			hasOnlineCalibration: true,
		});
		expect(view.canStart).toBe(false);
		expect(view.canReset).toBe(true);
	});

	test("blocks reset while another editor operation owns the lock", () => {
		const view = deriveOnlineCalibrationView({
			state: state({ status: "idle" }),
			mediaId: "media",
			availability: { enabled: false, reason: "busy" },
			hasOnlineCalibration: true,
		});
		expect(view.canReset).toBe(false);
	});

	test("projects a terminal result from another media as idle", () => {
		for (const status of [
			"success",
			"diagnostic",
			"failed",
			"cancelled",
			"reset",
		] as const) {
			const view = deriveOnlineCalibrationView({
				state: state({
					status,
					progress: 1,
					mediaId: "media-a",
					message: "stale diagnostic",
					error: "stale failure",
				}),
				mediaId: "media-b",
				availability: { enabled: true },
				hasOnlineCalibration: false,
			});
			expect(view).toMatchObject({
				status: "idle",
				statusKey: "plugin.panorama.online_calibration.status.idle",
				isActive: false,
				progressPercent: 0,
				canStart: true,
				canCancel: false,
				canReset: false,
			});
		}
	});

	test("keeps a terminal result and reset for the same media", () => {
		const view = deriveOnlineCalibrationView({
			state: state({ status: "success", progress: 1, mediaId: "media-a" }),
			mediaId: "media-a",
			availability: { enabled: true },
			hasOnlineCalibration: true,
		});
		expect(view.status).toBe("success");
		expect(view.statusKey).toBe(
			"plugin.panorama.online_calibration.status.success",
		);
		expect(view.canReset).toBe(true);
	});

	test("derives reset eligibility only from the current media result", () => {
		const withoutResult = deriveOnlineCalibrationView({
			state: state({ status: "success", progress: 1, mediaId: "media-a" }),
			mediaId: "media-a",
			availability: { enabled: true },
			hasOnlineCalibration: false,
		});
		expect(withoutResult.canReset).toBe(false);
	});

	test("does not project a terminal result without media identity", () => {
		const view = deriveOnlineCalibrationView({
			state: state({ status: "success", progress: 1 }),
			mediaId: "media-a",
			availability: { enabled: true },
			hasOnlineCalibration: false,
		});
		expect(view.status).toBe("idle");
		expect(view.canReset).toBe(false);
	});

	test("keeps an in-flight task visible across a selection change", () => {
		const view = deriveOnlineCalibrationView({
			state: state({ status: "running", progress: 0.5, mediaId: "media-a" }),
			mediaId: "media-b",
			availability: { enabled: false, reason: "busy" },
			hasOnlineCalibration: true,
		});
		expect(view.isActive).toBe(true);
		expect(view.canCancel).toBe(true);
		expect(view.canStart).toBe(false);
		expect(view.canReset).toBe(false);
	});
});

describe("online calibration call boundary", () => {
	test("does not start when a fresh availability read is unavailable", async () => {
		const calls: string[] = [];
		const result = await startOnlineCalibration(
			{
				getAvailability: () => ({
					enabled: false,
					reason: "provider-unavailable",
				}),
				start: async (elementId) => {
					calls.push(elementId);
				},
			},
			"element",
		);
		expect(result).toEqual({
			started: false,
			reason: "provider-unavailable",
		});
		expect(calls).toEqual([]);
	});

	test("normalizes an unknown unavailable reason at the call boundary", async () => {
		const result = await startOnlineCalibration(
			{
				getAvailability: () => ({ enabled: false, reason: "future-code" }),
				start: async () => {},
			},
			"element",
		);
		expect(result).toEqual({ started: false, reason: "unknown" });
	});

	test("passes the element through when availability is confirmed", async () => {
		const calls: string[] = [];
		const result = await startOnlineCalibration(
			{
				getAvailability: () => ({ enabled: true }),
				start: async (elementId) => {
					calls.push(elementId);
				},
			},
			"element",
		);
		expect(result).toEqual({ started: true });
		expect(calls).toEqual(["element"]);
	});

	test("reset requires a media target and no competing operation", async () => {
		const calls: string[] = [];
		const service = {
			reset: async (mediaId: string) => {
				calls.push(mediaId);
			},
		};
		expect(
			await resetOnlineCalibration(service, undefined, { enabled: true }),
		).toEqual({ reset: false, reason: "no-media" });
		expect(
			await resetOnlineCalibration(service, "media", {
				enabled: false,
				reason: "busy",
			}),
		).toEqual({ reset: false, reason: "busy" });
		expect(calls).toEqual([]);

		// A missing source calibration is recoverable by resetting the stored
		// online result, so that reason must not block reset.
		expect(
			await resetOnlineCalibration(service, "media", {
				enabled: false,
				reason: "missing-source-calibration",
			}),
		).toEqual({ reset: true });
		expect(calls).toEqual(["media"]);
	});
});
