"use client";

import { useState, useSyncExternalStore } from "react";
import { usePluginHost } from "@rimecut/api";
import type { PluginHost } from "@rimecut/api";
import { ONLINE_CALIBRATION_CAPABILITY } from "@rimecut/panorama-contract";
import {
	deriveOnlineCalibrationView,
	onlineCalibrationReasonKey,
	resetOnlineCalibration,
	startOnlineCalibration,
} from "./online-calibration";

type OnlineCalibrationService = NonNullable<
	PluginHost["editor"]["onlineCalibration"]
>;

interface CalibrationFeedback {
	/** Element/media the feedback was produced for. */
	readonly targetKey: string;
	readonly messageKey: string;
}

function calibrationTargetKey(
	elementId: string,
	mediaId: string | undefined,
): string {
	return `${elementId}\u0000${mediaId ?? ""}`;
}

/**
 * Optional host service gate. Hosts without `PluginEditorAPI.onlineCalibration`
 * must not render a dead calibration section or fall back to a private
 * implementation.
 */
export function PanoramaOnlineCalibrationSection({
	elementId,
	mediaId,
	hasOnlineCalibration,
}: {
	elementId: string;
	mediaId: string | undefined;
	hasOnlineCalibration: boolean;
}) {
	const { editor, capabilities } = usePluginHost();
	const service = editor.onlineCalibration;
	if (!service) return null;
	return (
		<ProviderGatedOnlineCalibrationSection
			capabilities={capabilities}
			service={service}
			elementId={elementId}
			mediaId={mediaId}
			hasOnlineCalibration={hasOnlineCalibration}
		/>
	);
}

function ProviderGatedOnlineCalibrationSection({
	capabilities,
	service,
	elementId,
	mediaId,
	hasOnlineCalibration,
}: {
	capabilities: PluginHost["capabilities"];
	service: OnlineCalibrationService;
	elementId: string;
	mediaId: string | undefined;
	hasOnlineCalibration: boolean;
}) {
	const getHasProvider = () =>
		Boolean(capabilities.get(ONLINE_CALIBRATION_CAPABILITY));
	const hasProvider = useSyncExternalStore(
		service.subscribe,
		getHasProvider,
		getHasProvider,
	);
	if (!hasProvider) return null;
	return (
		<OnlineCalibrationSection
			service={service}
			elementId={elementId}
			mediaId={mediaId}
			hasOnlineCalibration={hasOnlineCalibration}
		/>
	);
}

function OnlineCalibrationSection({
	service,
	elementId,
	mediaId,
	hasOnlineCalibration,
}: {
	service: OnlineCalibrationService;
	elementId: string;
	mediaId: string | undefined;
	hasOnlineCalibration: boolean;
}) {
	const { ui, t } = usePluginHost();
	const { Section, SectionHeader, SectionTitle, SectionContent } = ui;
	const state = useSyncExternalStore(
		service.subscribe,
		service.getState,
		service.getState,
	);
	// Availability can change without a task-state change (for example playback).
	// Use a primitive snapshot: getAvailability returns a fresh object each time.
	const getAvailabilityReason = () => {
		const current = service.getAvailability(elementId);
		return current.enabled ? null : (current.reason ?? "unknown");
	};
	const availabilityReason = useSyncExternalStore(
		service.subscribe,
		getAvailabilityReason,
		getAvailabilityReason,
	);
	const availability = {
		enabled: availabilityReason === null,
		...(availabilityReason === null ? {} : { reason: availabilityReason }),
	};
	const view = deriveOnlineCalibrationView({
		state,
		mediaId,
		availability,
		hasOnlineCalibration,
	});
	const targetKey = calibrationTargetKey(elementId, mediaId);
	const [feedback, setFeedback] = useState<CalibrationFeedback | null>(null);
	const [feedbackTargetKey, setFeedbackTargetKey] = useState(targetKey);
	// Local feedback describes one element/media target. Re-targeting the panel
	// (selection change, media swap) must not replay the previous target's
	// message, so drop it during render instead of waiting for an effect.
	if (feedbackTargetKey !== targetKey) {
		setFeedbackTargetKey(targetKey);
		setFeedback(null);
	}
	const activeFeedback =
		feedback && feedback.targetKey === targetKey ? feedback : null;

	const onStart = async () => {
		setFeedback(null);
		try {
			const result = await startOnlineCalibration(service, elementId);
			if (!result.started)
				setFeedback({
					targetKey,
					messageKey: onlineCalibrationReasonKey(result.reason),
				});
		} catch (error) {
			console.error("[online-calibration] start failed", {
				elementId,
				mediaId,
				error,
			});
			setFeedback({
				targetKey,
				messageKey: "plugin.panorama.online_calibration.status.failed",
			});
		}
	};

	const onReset = async () => {
		// Reset has a narrower prerequisite than start: a media target and no
		// competing editor-operation lease. Re-read it here instead of trusting
		// the render-time availability snapshot.
		setFeedback(null);
		try {
			const current = service.getAvailability(elementId);
			const result = await resetOnlineCalibration(service, mediaId, current);
			if (!result.reset)
				setFeedback({
					targetKey,
					messageKey: onlineCalibrationReasonKey(result.reason),
				});
		} catch (error) {
			console.error("[online-calibration] reset failed", {
				elementId,
				mediaId,
				error,
			});
			setFeedback({
				targetKey,
				messageKey: "plugin.panorama.online_calibration.action.reset_failed",
			});
		}
	};

	return (
		<Section
			collapsible
			sectionKey={`${elementId}:panorama-online-calibration`}
		>
			<SectionHeader>
				<SectionTitle>
					{t("plugin.panorama.section.online_calibration")}
				</SectionTitle>
			</SectionHeader>
			<SectionContent>
				<p className="text-muted-foreground px-2 pb-2 text-xs">
					{t("plugin.panorama.online_calibration.description")}
				</p>
				<div
					role="status"
					aria-live="polite"
					className="px-2"
					data-testid="panorama-online-calibration-status"
					data-status={view.status}
				>
					<div className="flex items-center justify-between gap-2">
						<span className="text-xs font-medium">{t(view.statusKey)}</span>
						{view.isActive && (
							<span className="text-muted-foreground text-xs tabular-nums">
								{t("plugin.panorama.online_calibration.progress", {
									percent: view.progressPercent,
								})}
							</span>
						)}
					</div>
					{view.isActive && (
						<progress
							className="mt-1 h-1 w-full"
							max={100}
							value={view.progressPercent}
							aria-label={t(view.statusKey)}
						/>
					)}
				</div>
				{view.showAvailabilityReason && view.availabilityReasonKey && (
					<p
						className="text-muted-foreground px-2 pt-1 text-xs"
						data-testid="panorama-online-calibration-reason"
					>
						{t(view.availabilityReasonKey)}
					</p>
				)}
				{activeFeedback && !view.isActive && (
					<p
						role="alert"
						className="text-destructive px-2 pt-1 text-xs"
						data-testid="panorama-online-calibration-feedback"
					>
						{t(activeFeedback.messageKey)}
					</p>
				)}
				<div className="flex gap-1 px-2 pt-2 pb-1">
					<button
						type="button"
						className="flex-1 rounded bg-accent px-2 py-1.5 text-xs hover:bg-accent/80 disabled:opacity-50"
						disabled={!view.canStart}
						data-testid="panorama-online-calibration-start"
						onClick={() => void onStart()}
					>
						{t("plugin.panorama.online_calibration.action.start")}
					</button>
					{view.canCancel && (
						<button
							type="button"
							className="rounded border px-2 py-1.5 text-xs hover:bg-accent/80"
							data-editor-operation-lock-allow
							data-testid="panorama-online-calibration-cancel"
							onClick={() => service.cancel()}
						>
							{t("plugin.panorama.online_calibration.action.cancel")}
						</button>
					)}
					<button
						type="button"
						className="flex-1 rounded border px-2 py-1.5 text-xs hover:bg-accent/80 disabled:opacity-50"
						disabled={!view.canReset}
						title={
							!view.canReset && !hasOnlineCalibration
								? t(
										"plugin.panorama.online_calibration.action.reset_unavailable",
									)
								: undefined
						}
						data-testid="panorama-online-calibration-reset"
						onClick={() => void onReset()}
					>
						{t("plugin.panorama.online_calibration.action.reset")}
					</button>
				</div>
			</SectionContent>
		</Section>
	);
}
