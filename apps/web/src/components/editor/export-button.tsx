"use client";

import { useEffect, useMemo, useState, useRef } from "react";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { getPropertySourceTime } from "@/lib/plugins/property-source-time";
import { getClipTimeAtSourceTime } from "@/lib/retime";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import { PreparationNotice } from "./preparation-notice";
import type { ClipStatusRange } from "@rimecut/api";
import { preparationTicks } from "./panels/timeline/clip-status-layout";
import { TransitionTopIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Progress } from "@/components/ui/progress";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/utils/ui";
import {
	downloadStreamingExport,
	sanitizeFilename,
} from "@/lib/export/streaming-output";
import {
	isExportSaveTargetPickerSupported,
	pickExportSaveTarget,
	type ExportSaveTarget,
} from "@/lib/export/save-target";
import { Check, Copy, Download, FolderOpen, RotateCcw } from "lucide-react";
import {
	EXPORT_FORMAT_VALUES,
	EXPORT_QUALITY_VALUES,
	EXPORT_RESOLUTION_PRESETS,
	type ExportFormat,
	type ExportQuality,
	type ExportResolutionHeight,
	formatExportRtf,
	getExportFileExtension,
	getExportMimeType,
} from "@/lib/export";
import {
	Section,
	SectionContent,
	SectionHeader,
	SectionTitle,
} from "@/components/section";
import { useEditor } from "@/hooks/use-editor";
import { DEFAULT_EXPORT_OPTIONS } from "@/lib/export/defaults";
import { getMainScene } from "@/lib/scenes";
import type { ExportResult } from "@/lib/export";
import { SUPPORTED_EXPORT_FORMATS } from "@/services/renderer/scene-exporter";
import { useT } from "@/lib/i18n";
import {
	calculateExportVideoBitrate,
	formatExportBitrateMbps,
} from "@/lib/export/bitrate";
import { calculateExportDimensions } from "@/lib/export/dimensions";
import { featureRegistry } from "@/lib/plugins/registry";
import { getExportVideoCodec } from "@/lib/export/encoder";
import {
	probeExportEncoder,
	type ExportEncoderAvailability,
	type ExportWebFallbackReason,
} from "@/lib/export/availability";

function isExportResolutionHeight(
	value: number,
): value is ExportResolutionHeight {
	return EXPORT_RESOLUTION_PRESETS.some((preset) => preset.height === value);
}

function isExportFormat(value: string): value is ExportFormat {
	return EXPORT_FORMAT_VALUES.some((formatValue) => formatValue === value);
}

function isExportQuality(value: string): value is ExportQuality {
	return EXPORT_QUALITY_VALUES.some((qualityValue) => qualityValue === value);
}

function availabilityKey(height: number, format: ExportFormat): string {
	return `${height}:${format}`;
}

export function shouldKeepExportDialogOpen({
	isExporting,
}: {
	isExporting: boolean;
}): boolean {
	return isExporting;
}

export function formatExportWebFallbackNotice({
	reason,
	format,
	width,
	height,
	t,
}: {
	reason: ExportWebFallbackReason;
	format: ExportFormat;
	width: number;
	height: number;
	t: (key: string, values?: Record<string, unknown>) => string;
}): string {
	const encoder = format === "mp4" ? "H.264" : "HEVC";
	switch (reason) {
		case "encoder-unavailable":
			return t("export.encoder.fallback_encoder_unavailable");
		case "audio-mux-unsupported":
			return t("export.encoder.fallback_audio_mux_unsupported");
		case "codec-unsupported":
			return t("export.encoder.fallback_codec_unsupported", { encoder });
		case "dimensions-exceeded":
			return t("export.encoder.fallback_dimensions_exceeded", {
				encoder,
				width,
				height,
			});
	}
}

export function ExportButton({ sceneId }: { sceneId?: string } = {}) {
	const [isExportDialogOpen, setIsExportDialogOpen] = useState(false);
	const editor = useEditor();
	const t = useT("editor");
	const activeProject = useEditor((e) => e.project.getActiveOrNull());
	const isExporting = useEditor((e) => e.project.getExportState().isExporting);
	const hasProject = !!activeProject;
	const targetScene = useEditor((e) =>
		sceneId === undefined
			? null
			: e.scenes.getScenes().find((scene) => scene.id === sceneId),
	);
	const label =
		sceneId === undefined
			? t("export.button")
			: t("scenes.export_scene", { name: targetScene?.name ?? "" });

	const handleDialogOpenChange = (open: boolean) => {
		if (!open && shouldKeepExportDialogOpen({ isExporting })) return;
		if (open && !isExporting) editor.project.clearExportState();
		if (!open) {
			editor.project.cancelExport();
			editor.project.clearExportState();
		}
		setIsExportDialogOpen(open);
	};

	return (
		<Dialog open={isExportDialogOpen} onOpenChange={handleDialogOpenChange}>
			<DialogTrigger asChild>
				<Button
					data-testid={
						sceneId === undefined ? "export-button" : "scene-export-button"
					}
					data-scene-id={sceneId}
					variant="ghost"
					size="icon"
					className={
						sceneId === undefined
							? "bg-primary text-primary-foreground hover:bg-primary/90 size-8 rounded-sm"
							: "text-muted-foreground hover:text-foreground size-6 rounded p-0.5"
					}
					aria-label={label}
					title={label}
					disabled={
						!hasProject ||
						isExporting ||
						(sceneId !== undefined && !targetScene)
					}
				>
					<HugeiconsIcon
						icon={TransitionTopIcon}
						className={sceneId === undefined ? undefined : "size-3.5"}
						aria-hidden="true"
					/>
				</Button>
			</DialogTrigger>
			{hasProject && isExportDialogOpen && (
				<ExportDialog sceneId={sceneId} onOpenChange={setIsExportDialogOpen} />
			)}
		</Dialog>
	);
}

function ExportDialog({
	onOpenChange,
	sceneId,
}: {
	onOpenChange: (open: boolean) => void;
	sceneId?: string;
}) {
	const editor = useEditor();
	const activeProject = useEditor((e) => e.project.getActive());
	const t = useT("editor");
	const exportState = useEditor((e) => e.project.getExportState());
	const targetScene = useEditor((e) => {
		const scenes = e.scenes.getScenes();
		return sceneId === undefined
			? getMainScene({ scenes })
			: scenes.find((scene) => scene.id === sceneId);
	});
	const idleTitle =
		sceneId === undefined
			? t("export.popover_title_idle")
			: t("export.scene_title", { name: targetScene?.name ?? "" });
	const activeTitle =
		sceneId === undefined
			? t("export.popover_title_active")
			: t("export.scene_title_active", { name: targetScene?.name ?? "" });
	const { isExporting, progress, rtf, result: exportResult } = exportState;
	const [format, setFormat] = useState<ExportFormat>(
		DEFAULT_EXPORT_OPTIONS.format,
	);
	const [quality, setQuality] = useState<ExportQuality>(
		DEFAULT_EXPORT_OPTIONS.quality,
	);
	const [shouldIncludeAudio, setShouldIncludeAudio] = useState<boolean>(
		DEFAULT_EXPORT_OPTIONS.includeAudio ?? true,
	);
	useEffect(() => {
		if (!isExporting) return;
		const observed = Number(document.body.dataset.testExportMaxProgress ?? 0);
		document.body.dataset.testExportMaxProgress = String(
			Math.max(observed, progress),
		);
	}, [isExporting, progress]);
	const [resolutionHeight, setResolutionHeight] =
		useState<ExportResolutionHeight>(
			DEFAULT_EXPORT_OPTIONS.resolutionHeight ?? 1080,
		);
	const [saveTarget, setSaveTarget] = useState<ExportSaveTarget | null>(null);
	const [deliveryError, setDeliveryError] = useState<string | null>(null);
	const canvasSize = activeProject.settings.canvasSize;
	const router = featureRegistry.getCodecBackendRouter();
	const [codecEpoch, setCodecEpoch] = useState(
		() => router.getSnapshot().epoch,
	);
	useEffect(
		() => router.subscribe(() => setCodecEpoch(router.getSnapshot().epoch)),
		[router],
	);
	const exportSize = useMemo(
		() =>
			calculateExportDimensions({
				resolutionHeight,
				renderWidth: canvasSize.width,
				renderHeight: canvasSize.height,
			}),
		[canvasSize.height, canvasSize.width, resolutionHeight],
	);
	const [encoderAvailability, setEncoderAvailability] = useState<{
		key: string;
		values: Record<string, ExportEncoderAvailability>;
	}>({ key: "", values: {} });

	const fps = activeProject.settings.fps;
	const encoderProbeKey = `${canvasSize.width}x${canvasSize.height}:${fps.numerator}/${fps.denominator}:${quality}:${String(shouldIncludeAudio)}:${codecEpoch}`;
	useEffect(() => {
		let current = true;
		const combos = EXPORT_RESOLUTION_PRESETS.flatMap((preset) => {
			const size = calculateExportDimensions({
				resolutionHeight: preset.height,
				renderWidth: canvasSize.width,
				renderHeight: canvasSize.height,
			});
			return SUPPORTED_EXPORT_FORMATS.map((candidate) => ({
				presetHeight: preset.height,
				width: size.width,
				height: size.height,
				format: candidate,
			}));
		});
		void Promise.all(
			combos.map(
				async (combo) =>
					[
						availabilityKey(combo.presetHeight, combo.format),
						await probeExportEncoder({
							format: combo.format,
							quality,
							width: combo.width,
							height: combo.height,
							fps,
							includeAudio: shouldIncludeAudio,
						}),
					] as const,
			),
		).then((entries) => {
			if (!current) return;
			const next: Record<string, ExportEncoderAvailability> = {};
			for (const [k, availability] of entries) {
				next[k] = availability;
			}
			setEncoderAvailability({ key: encoderProbeKey, values: next });
		});
		return () => {
			current = false;
		};
	}, [
		encoderProbeKey,
		canvasSize.width,
		canvasSize.height,
		fps,
		quality,
		shouldIncludeAudio,
	]);

	const qualityBitrates = useMemo(() => {
		const values: Partial<Record<ExportQuality, string>> = {};
		for (const candidate of EXPORT_QUALITY_VALUES) {
			values[candidate] = formatExportBitrateMbps(
				calculateExportVideoBitrate({
					codec: getExportVideoCodec(format),
					quality: candidate,
					width: exportSize.width,
					height: exportSize.height,
					fps,
				}),
			);
		}
		return values;
	}, [exportSize.height, exportSize.width, format, fps]);
	const currentEncoderAvailability =
		encoderAvailability.key === encoderProbeKey
			? encoderAvailability.values
			: {};
	const selectedEncoderAvailability = currentEncoderAvailability[
		availabilityKey(resolutionHeight, format)
	] ?? {
		status: "checking",
	};
	const selectedEncoderSupported =
		selectedEncoderAvailability.status === "available";

	const resolutionAvailability = useMemo(() => {
		const result: Record<number, "available" | "checking" | "unsupported"> = {};
		for (const preset of EXPORT_RESOLUTION_PRESETS) {
			let hasAvailable = false;
			let hasChecking = false;
			for (const candidate of SUPPORTED_EXPORT_FORMATS) {
				const a =
					currentEncoderAvailability[availabilityKey(preset.height, candidate)];
				if (!a || a.status === "checking") {
					hasChecking = true;
					continue;
				}
				if (a.status === "available") {
					hasAvailable = true;
					break;
				}
			}
			result[preset.height] = hasAvailable
				? "available"
				: hasChecking
					? "checking"
					: "unsupported";
		}
		return result;
	}, [currentEncoderAvailability]);

	// If the currently selected codec is unsupported at the currently selected
	// resolution, but another codec IS supported at that resolution, auto-switch
	// to it rather than forcing the user to notice the greyed radio and re-pick.
	useEffect(() => {
		const currentOk =
			currentEncoderAvailability[availabilityKey(resolutionHeight, format)]
				?.status === "available";
		if (currentOk) return;
		const alt =
			SUPPORTED_EXPORT_FORMATS.find((candidate) => {
				const availability =
					currentEncoderAvailability[
						availabilityKey(resolutionHeight, candidate)
					];
				return (
					availability?.status === "available" &&
					availability.fallbackReason === null
				);
			}) ??
			SUPPORTED_EXPORT_FORMATS.find(
				(candidate) =>
					currentEncoderAvailability[
						availabilityKey(resolutionHeight, candidate)
					]?.status === "available",
			);
		if (alt && alt !== format) setFormat(alt);
	}, [resolutionHeight, currentEncoderAvailability, format]);

	const saveTargetSupported = isExportSaveTargetPickerSupported();
	const suggestedFilename = `${sanitizeFilename(`${activeProject.metadata.name}${sceneId === undefined ? "" : `-${targetScene?.name ?? ""}`}`)}${getExportFileExtension({ format })}`;

	const handlePickSaveTarget = async () => {
		const target = await pickExportSaveTarget({
			suggestedName: suggestedFilename,
			extension: getExportFileExtension({ format }),
			mimeType: getExportMimeType({ format }),
		});
		if (target) setSaveTarget(target);
	};

	const [pending, setPending] = useState<
		ReturnType<typeof preparationTicks> | "error" | null
	>(null);
	const [checking, setChecking] = useState(false);
	const scan = useRef<AbortController | null>(null);
	useEffect(() => {
		if (!targetScene) return;
		setPending(null);
		setChecking(false);
		return () => {
			scan.current?.abort();
			scan.current = null;
		};
	}, [targetScene]);
	const handleExport = async () => {
		if (!targetScene || scan.current) return;
		const controller = new AbortController();
		scan.current = controller;
		setChecking(true);
		setPending(null);
		try {
			const assets = editor.media.getAssets();
			const total = { pending: 0, unsupported: 0, failed: 0 };
			for (const track of [
				targetScene.tracks.main,
				...targetScene.tracks.overlay,
			]) {
				if (track.type !== "video" || track.hidden) continue;
				for (const element of track.elements) {
					if (element.type !== "video" || element.hidden) continue;
					const mediaAsset = assets.find((a) => a.id === element.mediaId);
					const sources = injectionDispatcher.dispatch(
						"timeline.clipStatusRanges",
						{
							elementType: "video",
							element,
							selected: false,
							mediaAsset: mediaAsset as Record<string, unknown> | undefined,
							sourceTimeAtTimeline: (t) => getPropertySourceTime(element, t),
						},
					);
					const jobs: (readonly ClipStatusRange[])[] = [];
					for (const source of sources) {
						if (!source?.inspect) continue;
						const spans = await source.inspect(controller.signal);
						if (controller.signal.aborted) return;
						jobs.push(spans);
					}
					const gap = preparationTicks(jobs, element.duration, (t) =>
						getClipTimeAtSourceTime({
							sourceTime: Math.max(0, t - element.trimStart),
							sourceStart: element.trimStart,
							retime: element.retime,
						}),
					);
					total.pending += gap.pending;
					total.unsupported += gap.unsupported;
					total.failed += gap.failed;
				}
			}
			if (total.pending + total.failed + total.unsupported > 0) {
				setPending(total);
				return;
			}
		} catch {
			if (!controller.signal.aborted) setPending("error");
			return;
		} finally {
			if (scan.current === controller) {
				scan.current = null;
				setChecking(false);
			}
		}
		if (!controller.signal.aborted) await beginExport();
	};
	const beginExport = async () => {
		setPending(null);
		setDeliveryError(null);
		if (!activeProject || !selectedEncoderSupported) return;
		delete document.body.dataset.testExportDone;
		document.body.dataset.testExportStarted = "true";
		document.body.dataset.testExportIncludeAudio = String(shouldIncludeAudio);
		document.body.dataset.testExportMaxProgress = "0";
		document.body.dataset.testExportBytes = "0";

		const result = await editor.project.export({
			options: {
				sceneId,
				format,
				quality,
				fps,
				includeAudio: shouldIncludeAudio,
				resolutionHeight,
				saveTarget,
			},
		});

		if (result.cancelled) {
			editor.project.clearExportState();
			onOpenChange(false);
			return;
		}

		if (result.success) {
			let delivered = false;
			try {
				// A pre-picked destination was streamed to directly; downloading
				// the scratch copy would duplicate the file.
				if (
					!saveTarget &&
					result.output &&
					result.output.byteLength() > 0 &&
					document.body.dataset.testSuppressDownload !== "true"
				) {
					await downloadStreamingExport(result.output);
				}
				document.body.dataset.testExportBytes = String(
					result.output?.byteLength() ?? 0,
				);
				delivered = true;
			} catch (error) {
				setDeliveryError(
					error instanceof Error ? error.message : String(error),
				);
			} finally {
				await result.output?.close().catch(() => undefined);
				editor.project.clearExportState();
			}
			if (delivered) {
				document.body.dataset.testExportDone = "true";
				onOpenChange(false);
			}
		}
	};

	const handleCancel = () => {
		editor.project.cancelExport();
	};

	return (
		<DialogContent
			className="bg-background flex w-80 flex-col p-0"
			showCloseButton={!isExporting}
			onInteractOutside={(event) => {
				if (isExporting) event.preventDefault();
			}}
			onEscapeKeyDown={(event) => {
				if (isExporting) event.preventDefault();
			}}
		>
			<DialogTitle className="sr-only">
				{isExporting
					? activeTitle
					: deliveryError || (exportResult && !exportResult.success)
						? t("export.failed_heading")
						: idleTitle}
			</DialogTitle>
			<DialogDescription className="sr-only">
				{t("export.dialog_description")}
			</DialogDescription>
			{deliveryError || (exportResult && !exportResult.success) ? (
				<ExportError
					error={
						deliveryError || exportResult?.error || t("export.unknown_error")
					}
					errorCode={deliveryError ? undefined : exportResult?.errorCode}
					onRetry={handleExport}
				/>
			) : (
				<>
					<div className="flex items-center justify-between border-b p-3">
						<h3 className="text-sm font-medium">
							{isExporting ? activeTitle : idleTitle}
						</h3>
					</div>

					<div className="flex flex-col gap-4">
						{!isExporting && (
							<>
								<div className="flex flex-col">
									<Section
										collapsible
										defaultOpen={false}
										showTopBorder={false}
									>
										<SectionHeader>
											<SectionTitle>{t("export.section.encoder")}</SectionTitle>
										</SectionHeader>
										<SectionContent>
											<RadioGroup
												value={format}
												onValueChange={(value) => {
													if (isExportFormat(value)) setFormat(value);
												}}
											>
												{SUPPORTED_EXPORT_FORMATS.map((candidate) => {
													const availability = currentEncoderAvailability[
														availabilityKey(resolutionHeight, candidate)
													] ?? {
														status: "checking",
													};
													const disabled = availability.status !== "available";
													const status =
														availability.status === "checking"
															? t("export.encoder.checking")
															: availability.status === "available"
																? availability.fallbackReason !== null
																	? t("export.encoder.web_fallback")
																	: t("export.encoder.hardware")
																: t("export.encoder.unsupported");
													return (
														<div
															key={candidate}
															className="flex items-start space-x-2"
														>
															<RadioGroupItem
																value={candidate}
																id={`encoder-${candidate}`}
																disabled={disabled}
															/>
															<Label
																htmlFor={`encoder-${candidate}`}
																className={cn(
																	"flex flex-col gap-0.5",
																	disabled && "text-muted-foreground",
																)}
															>
																<span>
																	{candidate === "mp4"
																		? t("export.encoder.h264")
																		: t("export.encoder.hevc")}
																</span>
																<span className="text-xs font-normal">
																	{status}
																</span>
															</Label>
														</div>
													);
												})}
											</RadioGroup>
										</SectionContent>
									</Section>

									<Section collapsible defaultOpen={false}>
										<SectionHeader>
											<SectionTitle>{t("export.section.quality")}</SectionTitle>
										</SectionHeader>
										<SectionContent>
											<RadioGroup
												value={quality}
												onValueChange={(value) => {
													if (isExportQuality(value)) setQuality(value);
												}}
											>
												{EXPORT_QUALITY_VALUES.map((candidate) => (
													<div
														key={candidate}
														className="flex items-center space-x-2"
													>
														<RadioGroupItem
															value={candidate}
															id={`quality-${candidate}`}
														/>
														<Label htmlFor={`quality-${candidate}`}>
															{t(`export.quality_option.${candidate}`, {
																bitrate: qualityBitrates[candidate],
															})}
														</Label>
													</div>
												))}
											</RadioGroup>
										</SectionContent>
									</Section>

									<Section collapsible defaultOpen={false}>
										<SectionHeader>
											<SectionTitle>
												{t("export.section.resolution")}
											</SectionTitle>
										</SectionHeader>
										<SectionContent>
											<RadioGroup
												value={String(resolutionHeight)}
												onValueChange={(value) => {
													const height = Number(value);
													if (isExportResolutionHeight(height)) {
														setResolutionHeight(height);
													}
												}}
											>
												{EXPORT_RESOLUTION_PRESETS.map((preset) => {
													const size = calculateExportDimensions({
														resolutionHeight: preset.height,
														renderWidth: canvasSize.width,
														renderHeight: canvasSize.height,
													});
													const status =
														resolutionAvailability[preset.height] ?? "checking";
													const disabled = status === "unsupported";
													return (
														<div
															key={preset.height}
															className="flex items-center space-x-2"
														>
															<RadioGroupItem
																value={String(preset.height)}
																id={`res-${preset.height}`}
																disabled={disabled}
															/>
															<Label
																htmlFor={`res-${preset.height}`}
																className={cn(
																	disabled && "text-muted-foreground",
																)}
															>
																{preset.label} ({size.width}×{size.height})
															</Label>
														</div>
													);
												})}
											</RadioGroup>
										</SectionContent>
									</Section>
									<Section collapsible defaultOpen={false}>
										<SectionHeader>
											<SectionTitle>{t("export.section.audio")}</SectionTitle>
										</SectionHeader>
										<SectionContent>
											<div className="flex items-center space-x-2">
												<Checkbox
													id="include-audio"
													checked={shouldIncludeAudio}
													onCheckedChange={(checked) =>
														setShouldIncludeAudio(!!checked)
													}
												/>
												<Label htmlFor="include-audio">
													{t("export.include_audio")}
												</Label>
											</div>
										</SectionContent>
									</Section>

									{saveTargetSupported && (
										<Section collapsible defaultOpen={false}>
											<SectionHeader>
												<SectionTitle>
													{t("export.section.save_location")}
												</SectionTitle>
											</SectionHeader>
											<SectionContent>
												<div className="flex flex-col gap-2">
													<div className="text-muted-foreground flex items-center gap-2 text-xs">
														<FolderOpen className="size-4 shrink-0" />
														<span className="min-w-0 flex-1 truncate">
															{saveTarget
																? saveTarget.filename
																: t("export.save_location.default")}
														</span>
														{saveTarget && (
															<button
																type="button"
																className="text-foreground shrink-0 underline underline-offset-2"
																onClick={() => setSaveTarget(null)}
															>
																{t("export.save_location.clear")}
															</button>
														)}
													</div>
													<Button
														variant="outline"
														size="sm"
														className="w-full"
														data-testid="export-pick-save-target"
														onClick={() => void handlePickSaveTarget()}
													>
														{t("export.save_location.browse")}
													</Button>
												</div>
											</SectionContent>
										</Section>
									)}
								</div>

								{selectedEncoderAvailability.status === "available" &&
									selectedEncoderAvailability.fallbackReason !== null && (
										<p
											role="status"
											data-testid="export-web-fallback-notice"
											className="mx-3 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-700 dark:text-amber-300"
										>
											{formatExportWebFallbackNotice({
												reason: selectedEncoderAvailability.fallbackReason,
												format,
												width: exportSize.width,
												height: exportSize.height,
												t,
											})}
										</p>
									)}

								{selectedEncoderAvailability.status === "unsupported" && (
									<p className="text-destructive px-3 text-xs">
										{selectedEncoderAvailability.reason === "probe-failed"
											? t("export.encoder.probe_failed")
											: t("export.encoder.current_config_unsupported", {
													encoder: format === "mp4" ? "H.264" : "HEVC",
												})}
									</p>
								)}

								<div className="p-3 pt-0">
									{pending !== null && (
										<div role="alert" className="mb-3 grid gap-2 text-sm">
											<PreparationNotice
												ticksPerSecond={TICKS_PER_SECOND}
												pending={pending}
												t={t}
											/>
											<Button
												variant="outline"
												disabled={checking || !selectedEncoderSupported}
												onClick={beginExport}
											>
												{t("export.accept_original")}
											</Button>
											<Button
												variant="ghost"
												onClick={() => onOpenChange(false)}
											>
												{t("export.back_timeline")}
											</Button>
										</div>
									)}
									<Button
										onClick={handleExport}
										disabled={!selectedEncoderSupported || checking}
										className="w-full gap-2"
										data-testid="export-confirm-button"
									>
										<Download className="size-4" />
										{checking
											? t("export.checking")
											: pending !== null
												? t("export.check_again")
												: t("export.button")}
									</Button>
								</div>
							</>
						)}

						{isExporting && (
							<ExportProgressView
								progress={progress}
								rtf={rtf}
								onCancel={handleCancel}
								t={t}
							/>
						)}
					</div>
				</>
			)}
		</DialogContent>
	);
}

export function ExportProgressView({
	progress,
	rtf,
	onCancel,
	t,
}: {
	progress: number;
	rtf: number | null;
	onCancel: () => void;
	t: (key: string, values?: Record<string, unknown>) => string;
}) {
	return (
		<div className="space-y-4 p-3">
			<div className="flex flex-col gap-2">
				<div className="flex items-center justify-between text-sm">
					<span>
						{progress >= 0.999
							? t("export.finalizing")
							: t("export.progress_current", { percent: progress })}
					</span>
					<span>{t("export.progress_max")}</span>
				</div>
				<Progress value={progress * 100} className="h-2" />
			</div>
			<div className="flex items-center justify-between gap-3">
				<span
					data-testid="export-rtf"
					title={t("export.rtf_tooltip")}
					className="text-muted-foreground text-xs whitespace-nowrap tabular-nums"
				>
					{t("export.rtf_label")}{" "}
					<span
						className={rtf !== null ? "text-foreground font-medium" : undefined}
					>
						{formatExportRtf(rtf)}
					</span>
				</span>
				<Button
					data-testid="export-cancel-button"
					variant="outline"
					size="sm"
					onClick={onCancel}
				>
					{t("export.cancel")}
				</Button>
			</div>
		</div>
	);
}

function ExportError({
	error,
	errorCode,
	onRetry,
}: {
	error: string;
	errorCode?: ExportResult["errorCode"];
	onRetry: () => void;
}) {
	const t = useT("editor");
	const [copied, setCopied] = useState(false);
	const message = errorCode ? t(`export.errors.${errorCode}`) : error;

	const handleCopy = async () => {
		await navigator.clipboard.writeText(message);
		setCopied(true);
		setTimeout(() => setCopied(false), 1000);
	};

	return (
		<div className="space-y-4 p-3">
			<div className="flex flex-col gap-1.5">
				<p className="text-destructive text-sm font-medium">
					{t("export.failed_heading")}
				</p>
				<p
					className="text-muted-foreground text-xs"
					data-testid="export-error-message"
				>
					{message}
				</p>
			</div>

			<div className="flex gap-2">
				<Button
					variant="outline"
					size="sm"
					className="h-8 flex-1 text-xs"
					onClick={handleCopy}
				>
					{copied ? <Check className="text-constructive" /> : <Copy />}
					{t("export.copy")}
				</Button>
				<Button
					variant="outline"
					size="sm"
					className="h-8 flex-1 text-xs"
					onClick={onRetry}
				>
					<RotateCcw />
					{t("export.retry")}
				</Button>
			</div>
		</div>
	);
}
