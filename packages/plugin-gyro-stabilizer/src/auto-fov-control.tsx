"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MediaSource } from "@rimecut/api";
import { usePluginHost } from "@rimecut/api/react";
import type { GyroFovProvider, GyroFovResult } from "@rimecut/gyro-contract";
import { resolveGyroProviders } from "./pose-sessions";
import { getGyroTexturePipeline } from "./runtime-services";
import { FramingSlider } from "./framing-slider";
import { buildParams } from "./scene";

export interface FovControlProps {
	provider: GyroFovProvider;
	assetId: string;
	mediaAsset: Readonly<Record<string, unknown>>;
	source: MediaSource;
	timeRangeUs: readonly [number, number];
	elementId: string;
	trackId: string;
	fixedFov?: number;
	fovPresets?: readonly number[];
	fixedLensAmount?: number;
	elementParams?: Record<string, unknown>;
	optimizeOnOpen?: boolean;
	onApplied?: () => void;
}

export function AutoFovControl({
	provider,
	assetId,
	mediaAsset,
	source,
	timeRangeUs,
	elementId,
	trackId,
	fixedFov,
	fovPresets,
	fixedLensAmount,
	elementParams,
	optimizeOnOpen,
	onApplied,
}: FovControlProps) {
	const {
		editor,

		t,
	} = usePluginHost();
	const [draft, setDraft] = useState<number>();
	const candidate = draft ?? fixedFov;
	const [lensDraft, setLensDraft] = useState<number>();
	const lens = lensDraft ?? fixedLensAmount;
	const previewFrame = useRef<number | undefined>(undefined);
	const hasPreview = useRef(false);
	const pendingPreview = useRef<() => void>(() => {});
	const discardPreview = () => {
		if (previewFrame.current !== undefined)
			cancelAnimationFrame(previewFrame.current);
		previewFrame.current = undefined;
		if (hasPreview.current)
			editor.timeline.discardPreviewForElement({ elementId });
		hasPreview.current = false;
	};
	useLayoutEffect(
		() => () => {
			if (previewFrame.current !== undefined)
				cancelAnimationFrame(previewFrame.current);
			if (hasPreview.current)
				editor.timeline.discardPreviewForElement({ elementId });
		},
		[editor, elementId],
	);
	const operation = useRef<AbortController | null>(null);
	const [status, setStatus] = useState<
		GyroFovResult["status"] | "scanning" | "failed"
	>();
	useLayoutEffect(() => () => operation.current?.abort(), []);

	const [missing, setMissing] = useState(0);
	const cancel = () => {
		if (operation.current) {
			operation.current.abort();
			operation.current = null;
			setStatus(undefined);
		}
	};
	const preview = (fov: number, amount: number) => {
		cancel();
		setStatus(undefined);
		setDraft(fov);
		setLensDraft(amount);
		pendingPreview.current = () => {
			hasPreview.current = true;
			editor.timeline.previewElements({
				updates: [
					{
						trackId,
						elementId,
						updates: {
							params: {
								...elementParams,
								"gyro.fov": fov,
								"gyro.lensCorrectionAmount": amount,
								"gyro.framingPreview": true,
							},
						},
					},
				],
			});
		};
		if (previewFrame.current === undefined)
			previewFrame.current = requestAnimationFrame(() => {
				previewFrame.current = undefined;
				pendingPreview.current();
			});
	};
	const run = async (requested = candidate, amount = lens) => {
		cancel();
		discardPreview();
		const edit = editor.timeline.captureSelectedElementEdit?.({
			trackId,
			elementId,
		});
		const texture = getGyroTexturePipeline();
		if (!edit || !texture.probeFrameTimesUs) {
			setStatus("failed");
			return;
		}
		const controller = new AbortController();
		operation.current = controller;
		const { signal } = controller;
		const unsubscribe = editor.timeline.subscribe(() => {
			if (!edit.isCurrent()) controller.abort();
		});
		setStatus("scanning");
		setMissing(0);
		try {
			const params = buildParams(
				requested === undefined
					? edit.params
					: {
							...edit.params,
							"gyro.fov": requested,
							"gyro.fixedView": true,
							"gyro.lensCorrectionAmount": amount,
						},
				mediaAsset,
			);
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
					!(await edit.mergeParams(
						requested === undefined
							? { "gyro.fov": result.fov }
							: {
									"gyro.fixedView": true,
									"gyro.fov": result.fov,
									"gyro.lensCorrectionAmount": amount ?? 0,
								},
						signal,
					)))
			) {
				controller.abort();
				return;
			}
			if (operation.current === controller && !signal.aborted) {
				if (result.status === "applied") {
					setDraft(undefined);
					setLensDraft(undefined);
					setMissing(result.missingFrames ?? 0);
					onApplied?.();
				}
				setStatus(result.status);
			}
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

	const initialOptimization = useRef(optimizeOnOpen ? run : undefined);
	useEffect(() => {
		void initialOptimization.current?.();
	}, []);

	return (
		<div className="flex flex-col gap-2">
			{candidate !== undefined && (
				<>
					<div className="flex items-center gap-2">
						{fovPresets?.map((fov) => (
							<button
								type="button"
								className="rounded border px-2"
								key={fov}
								onClick={() => {
									setDraft(fov);
									void run(fov);
								}}
							>
								{Number((100 * fov).toFixed(2))}%
							</button>
						))}
						<output>{Math.round(candidate * 100)}%</output>
					</div>
					<FramingSlider
						min={10}
						max={100}
						step={1}
						value={[Math.round(candidate * 100)]}
						onValueChange={([percent]) => preview(percent / 100, lens ?? 0)}
						onValueCommit={([percent]) =>
							queueMicrotask(() => void run(percent / 100, lens))
						}
					/>
					<label>
						{t("plugin.gyro-stabilizer.field.lens_correction")}{" "}
						<output>{(lens ?? 0).toFixed(2)}</output>
					</label>
					<FramingSlider
						aria-label={t("plugin.gyro-stabilizer.field.lens_correction")}
						min={0}
						max={1}
						step={0.01}
						value={[lens ?? 0]}
						onValueChange={([amount]) => preview(candidate, amount)}
						onValueCommit={([amount]) =>
							queueMicrotask(() => void run(candidate, amount))
						}
					/>
				</>
			)}
			<div className="flex items-center gap-2">
				<button
					data-testid="gyro-auto-fov"
					type="button"
					onClick={() => (operation.current ? cancel() : void run())}
					className="rounded border px-2 py-1 text-xs"
				>
					{t(
						status === "scanning"
							? "plugin.gyro-stabilizer.auto_fov.cancel"
							: fixedFov !== undefined
								? "plugin.gyro-stabilizer.field.optimize_view"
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
						{missing > 0 && status === "applied"
							? `${t("plugin.gyro-stabilizer.field.missing_rs")} ${missing}`
							: fixedFov !== undefined && status === "no_fit"
								? t("plugin.gyro-stabilizer.field.fixed_view_outside")
								: t(`plugin.gyro-stabilizer.auto_fov.${status}`)}
					</span>
				)}
			</div>
		</div>
	);
}
