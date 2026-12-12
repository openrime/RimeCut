"use client";

import { useLayoutEffect, useRef, useState } from "react";
import type { MediaSource } from "@rimecut/api";
import { usePluginHost } from "@rimecut/api/react";
import type { GyroFovProvider, GyroFovResult } from "@rimecut/gyro-contract";
import { resolveGyroProviders } from "./pose-sessions";
import { getGyroTexturePipeline } from "./runtime-services";
import { buildParams } from "./scene";

export function AutoFovControl({
	provider,
	assetId,
	mediaAsset,
	source,
	timeRangeUs,
	elementId,
	trackId,
}: {
	provider: GyroFovProvider;
	assetId: string;
	mediaAsset: Readonly<Record<string, unknown>>;
	source: MediaSource;
	timeRangeUs: readonly [number, number];
	elementId: string;
	trackId: string;
}) {
	const { editor, t } = usePluginHost();
	const operation = useRef<AbortController | null>(null);
	const [status, setStatus] = useState<
		GyroFovResult["status"] | "scanning" | "failed"
	>();
	useLayoutEffect(() => () => operation.current?.abort(), []);

	const run = async () => {
		if (operation.current) {
			operation.current.abort();
			operation.current = null;
			setStatus(undefined);
			return;
		}
		const edit = editor.timeline.captureSelectedElementEdit?.({
			trackId,
			elementId,
		});
		const texture = getGyroTexturePipeline();
		if (!edit || !texture.probeFrameTimesUs) return;
		const controller = new AbortController();
		operation.current = controller;
		const { signal } = controller;
		const unsubscribe = editor.timeline.subscribe(() => {
			if (!edit.isCurrent()) controller.abort();
		});
		setStatus("scanning");
		try {
			const params = buildParams(edit.params, mediaAsset);
			const sourceInfo = mediaAsset.gyro;
			if (
				!params ||
				params.mode !== "offline" ||
				params.panoramic ||
				!sourceInfo ||
				typeof sourceInfo !== "object"
			) {
				setStatus("missing_timing");
				return;
			}
			const result = await provider.estimate({
				assetId,
				sourceInfo: sourceInfo as Readonly<Record<string, unknown>>,
				params,
				timeRangeUs,
				fusion: resolveGyroProviders().fusion,
				frameTimes: () =>
					texture.probeFrameTimesUs?.(source, signal) ?? Promise.resolve([]),
				signal,
			});
			signal.throwIfAborted();
			if (!edit.isCurrent()) {
				controller.abort();
				return;
			}
			unsubscribe();
			if (
				result.status === "applied" &&
				(!Number.isFinite(result.fov) ||
					result.fov < 0.1 ||
					result.fov > 1 ||
					!(await edit.mergeParams({ "gyro.fov": result.fov }, signal)))
			) {
				controller.abort();
				return;
			}
			if (operation.current === controller && !signal.aborted)
				setStatus(result.status);
		} catch (error) {
			if (!signal.aborted) {
				console.warn("[gyro-stabilizer] Auto FOV failed:", error);
				setStatus("failed");
			}
		} finally {
			unsubscribe();
			if (operation.current === controller) {
				operation.current = null;
				if (signal.aborted) setStatus(undefined);
			}
		}
	};

	return (
		<div className="flex items-center gap-2">
			<button
				data-testid="gyro-auto-fov"
				type="button"
				onClick={() => void run()}
				className="rounded border px-2 py-1 text-xs"
			>
				{t(
					status === "scanning"
						? "plugin.gyro-stabilizer.auto_fov.cancel"
						: "plugin.gyro-stabilizer.auto_fov.label",
				)}
			</button>
			{status && (
				<span
					role="status"
					data-testid="gyro-auto-fov-status"
					data-status={status}
					className="text-xs text-muted-foreground"
				>
					{t(`plugin.gyro-stabilizer.auto_fov.${status}`)}
				</span>
			)}
		</div>
	);
}
