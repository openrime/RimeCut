"use client";

import { useSyncExternalStore } from "react";
import {
	getPanoramaRuntimeTelemetrySnapshot,
	subscribePanoramaRuntimeTelemetry,
} from "@rimecut/panorama-contract";
import { useT } from "@/lib/i18n";

function telemetryNumber(
	value: string | number | boolean | null | undefined,
): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function StaticEmaTelemetryOverlay({
	frames,
	previewSessionId,
}: {
	previewSessionId?: string;
	frames: readonly {
		instanceKey?: string;
		sourcePtsUs: number;
		previewSessionId?: string;
		surfaceId?: string;
		frameIndex?: number;
	}[];
}) {
	const t = useT("editor.panels");
	const samples = useSyncExternalStore(
		subscribePanoramaRuntimeTelemetry,
		getPanoramaRuntimeTelemetrySnapshot,
		getPanoramaRuntimeTelemetrySnapshot,
	);
	const frameIdentity = new Set(
		frames
			.filter(
				(frame) =>
					previewSessionId !== undefined &&
					frame.previewSessionId === previewSessionId &&
					typeof frame.instanceKey === "string" &&
					typeof frame.surfaceId === "string" &&
					typeof frame.frameIndex === "number",
			)
			.map((frame) =>
				JSON.stringify([
					frame.previewSessionId,
					frame.instanceKey,
					frame.surfaceId,
					frame.frameIndex,
					frame.sourcePtsUs,
				]),
			),
	);
	const telemetry = samples.findLast(
		(sample) =>
			sample.channel === "temporal-ema" &&
			sample.values.mode === "nn-features" &&
			sample.previewSessionId === previewSessionId &&
			frameIdentity.has(
				JSON.stringify([
					sample.previewSessionId,
					sample.instanceKey,
					sample.surfaceId,
					sample.frameIndex,
					sample.ptsUs,
				]),
			),
	);
	if (!telemetry) return null;

	const activity = telemetryNumber(telemetry.values.activity);
	const dtMs = telemetryNumber(telemetry.values.dtMs);
	const seamAlpha = telemetryNumber(telemetry.values.seamAlpha);
	const outerAlpha = telemetryNumber(telemetry.values.outerAlpha);
	const decision =
		typeof telemetry.values.decision === "string"
			? telemetry.values.decision
			: t("preview.ema_telemetry.unknown");
	const emaApplied = telemetry.values.emaApplied === true;

	return (
		<div className="pointer-events-none absolute bottom-3 left-3 z-20 max-w-[calc(100%-1.5rem)] bg-black/75 px-2 py-1.5 font-mono text-[11px] leading-4 text-white shadow-sm [font-variant-numeric:tabular-nums]">
			{emaApplied &&
			seamAlpha !== null &&
			outerAlpha !== null &&
			activity !== null &&
			dtMs !== null ? (
				<>
					<div>
						{t("preview.ema_telemetry.center")} {seamAlpha.toFixed(3)}
						&nbsp;&nbsp; {t("preview.ema_telemetry.edge")}{" "}
						{outerAlpha.toFixed(3)}
					</div>
					<div>
						{t("preview.ema_telemetry.activity")} {activity.toFixed(3)}
						&nbsp;&nbsp; dt {dtMs.toFixed(1)} ms
					</div>
					<div>{decision}</div>
				</>
			) : (
				<>
					<div>{t("preview.ema_telemetry.off")}</div>
					<div>{decision}</div>
				</>
			)}
		</div>
	);
}
