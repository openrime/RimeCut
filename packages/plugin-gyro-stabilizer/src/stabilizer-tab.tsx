"use client";

import { useEffect, useRef, useState } from "react";
import type { DualLensCalibration } from "@rimecut/media-telemetry";
import type { GyroMetadata } from "@rimecut/gyro-engine-wasm";
import type { GyroProcessingMode } from "@rimecut/gyro-contract";
import { resolveGyroMethodSelection } from "@rimecut/gyro-contract";
import type {
	MediaSource,
	PluginPropertyTab,
	PropertyTabContext,
} from "@rimecut/api";
import {
	usePluginHost,
	usePropertyDraft,
	formatNumberForDisplay,
	getFractionDigitsForStep,
	snapToStep,
} from "@rimecut/api/react";
import { WavesIcon } from "lucide-react";
import { FramingSlider } from "./framing-slider";
import { AutoFovControl } from "./auto-fov-control";
import { createLatestPreviewScheduler } from "./preview-scheduler";
import type { LatestPreviewScheduler } from "./preview-scheduler";
import {
	getGyroTexturePipeline,
	getGyroSyncProvider,
} from "./runtime-services";

import type {
	GyroSyncInput,
	StabilizerReadoutResult,
	StabilizerSyncResult,
	SyncCostPoint,
	SyncCurvePoint,
} from "@rimecut/gyro-contract";
import {
	getActiveGyroMethodCatalog,
	getAvailableGyroFusionMethods,
	getAvailableGyroSmoothingMethods,
	transitionGyroMethodSelection,
} from "./method-catalog";

type Element = {
	id: string;
	params: Record<string, unknown>;
	animations?: Record<string, unknown>;
};

function SyncCurveChart({ result }: { result: StabilizerSyncResult }) {
	const { t } = usePluginHost();
	const width = 560;
	const height = 150;
	const maxSpeed = Math.max(
		1,
		...result.curve.flatMap((point) => [
			point.optical,
			point.imuBefore,
			point.imuAfter,
		]),
	);
	const path = (
		key: keyof Pick<SyncCurvePoint, "optical" | "imuBefore" | "imuAfter">,
	) =>
		result.curve
			.map((point, index) => {
				const x = (index / Math.max(result.curve.length - 1, 1)) * width;
				const y = height - 8 - (point[key] / maxSpeed) * (height - 16);
				const startsWindow =
					index === 0 || point.window !== result.curve[index - 1].window;
				return `${startsWindow ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
			})
			.join(" ");
	return (
		<div className="space-y-1 rounded border p-2 text-[10px]">
			<div className="flex flex-wrap gap-3">
				<span className="font-medium">
					{t("plugin.gyro-stabilizer.sync.speed_title")}
				</span>
				<span className="text-blue-500">
					{t("plugin.gyro-stabilizer.sync.optical")}
				</span>
				<span className="text-orange-500">
					{t("plugin.gyro-stabilizer.sync.imu_before", {
						offset: result.beforeOffsetMs.toFixed(2),
					})}
				</span>
				<span className="text-green-500">
					{t("plugin.gyro-stabilizer.sync.imu_after", {
						offset: result.offsetMs.toFixed(2),
					})}
				</span>
			</div>
			<svg
				viewBox={`0 0 ${width} ${height}`}
				className="h-36 w-full bg-muted/30"
				role="img"
				aria-label={t("plugin.gyro-stabilizer.sync.speed_aria")}
			>
				<path
					d={path("optical")}
					fill="none"
					stroke="#3b82f6"
					strokeWidth="1.5"
				/>
				<path
					d={path("imuBefore")}
					fill="none"
					stroke="#f97316"
					strokeWidth="1.25"
					strokeDasharray="4 3"
				/>
				<path
					d={path("imuAfter")}
					fill="none"
					stroke="#22c55e"
					strokeWidth="1.5"
				/>
			</svg>
		</div>
	);
}

function SyncCostChart({ result }: { result: StabilizerSyncResult }) {
	const { t } = usePluginHost();
	const width = 560;
	const height = 150;
	const grouped = new Map<number, SyncCostPoint[]>();
	for (const point of result.costCurve) {
		const points = grouped.get(point.window) ?? [];
		points.push(point);
		grouped.set(point.window, points);
	}
	const minOffset = Math.min(
		...result.costCurve.map((point) => point.offsetMs),
	);
	const maxOffset = Math.max(
		...result.costCurve.map((point) => point.offsetMs),
	);
	const x = (offsetMs: number) =>
		((offsetMs - minOffset) / Math.max(maxOffset - minOffset, 1)) * width;
	const path = (points: SyncCostPoint[]) => {
		const minCost = Math.min(...points.map((point) => point.cost));
		const logs = points.map((point) =>
			Math.log1p(point.cost / Math.max(minCost, 1e-12)),
		);
		const maxLog = Math.max(...logs, 1);
		return points
			.map((point, index) => {
				const y = height - 8 - (logs[index] / maxLog) * (height - 16);
				return `${index === 0 ? "M" : "L"}${x(point.offsetMs).toFixed(1)},${y.toFixed(1)}`;
			})
			.join(" ");
	};
	const colors = ["#3b82f6", "#f97316", "#22c55e", "#a855f7", "#eab308"];
	return (
		<div className="space-y-1 rounded border p-2 text-[10px]">
			<div>
				<span className="font-medium">
					{t("plugin.gyro-stabilizer.sync.cost_title")}
				</span>
				<span className="ml-2 text-muted-foreground">
					{t("plugin.gyro-stabilizer.sync.cost_summary", {
						cost: result.cost.toPrecision(3),
						improvement: (result.improvement * 100).toFixed(1),
						margin: (result.margin * 100).toFixed(1),
					})}
				</span>
			</div>
			<svg
				viewBox={`0 0 ${width} ${height}`}
				className="h-36 w-full bg-muted/30"
				role="img"
				aria-label={t("plugin.gyro-stabilizer.sync.cost_aria")}
			>
				{[...grouped.entries()].map(([window, points]) => (
					<path
						key={window}
						d={path(points)}
						fill="none"
						stroke={colors[window % colors.length]}
						strokeWidth="1.25"
					/>
				))}
				<line
					x1={x(result.offsetMs)}
					x2={x(result.offsetMs)}
					y1="0"
					y2={height}
					stroke="currentColor"
					strokeDasharray="3 3"
				/>
			</svg>
		</div>
	);
}

function getNum(element: Element, key: string, fallback: number): number {
	const v = element.params[key];
	return typeof v === "number" ? v : fallback;
}

function getBool(element: Element, key: string, fallback: boolean): boolean {
	const v = element.params[key];
	return typeof v === "boolean" ? v : fallback;
}

function getString(element: Element, key: string, fallback: string): string {
	const v = element.params[key];
	return typeof v === "string" ? v : fallback;
}

function StabilizerSliderField({
	element,
	trackId,
	paramKey,
	label,
	min,
	max,
	step,
	suffix,
	defaultValue,
	fallbackValue,
	showSlider = true,
	disabled = false,
}: {
	element: Element;
	trackId: string;
	paramKey: string;
	label: string;
	min: number;
	max: number;
	step: number;
	suffix?: string;
	defaultValue: number;
	fallbackValue?: number;
	showSlider?: boolean;
	disabled?: boolean;
}) {
	const { editor, ui } = usePluginHost();
	const { SectionField, NumberField, Slider } = ui;
	const framing =
		paramKey === "gyro.fov" || paramKey === "gyro.lensCorrectionAmount";
	const ValueSlider = framing ? FramingSlider : Slider;
	const storedValue = getNum(element, paramKey, defaultValue);

	const value =
		storedValue < 0 &&
		typeof fallbackValue === "number" &&
		Number.isFinite(fallbackValue)
			? fallbackValue
			: storedValue;
	const fractionDigits = getFractionDigitsForStep(step);
	const pendingRef = useRef(value);
	const [sliderValue, setSliderValue] = useState<number | null>(null);
	const displayValue = sliderValue ?? value;
	const previewValueRef = useRef<(nextValue: number) => void>(() => {});
	const schedulerRef = useRef<LatestPreviewScheduler | null>(null);

	const applyPreview = (nextValue: number) => {
		const clamped = Math.max(min, Math.min(max, snapToStep(nextValue, step)));
		pendingRef.current = clamped;
		setSliderValue(clamped);
		editor.timeline.previewElements({
			updates: [
				{
					trackId,
					elementId: element.id,
					updates: {
						params: {
							...element.params,
							[paramKey]: clamped,
							...(framing && {
								"gyro.framingPreview": true,
							}),
						},
					},
				},
			],
		});
	};
	previewValueRef.current = applyPreview;
	if (schedulerRef.current === null) {
		const update = (value: number) => previewValueRef.current(value);
		schedulerRef.current = framing
			? createLatestPreviewScheduler(update)
			: createLatestPreviewScheduler(
					update,
					(callback) => window.setTimeout(callback, 80),
					(id) => window.clearTimeout(id),
					true,
				);
	}
	useEffect(() => () => schedulerRef.current?.cancel(), []);

	const commit = (nextValue: number) => {
		schedulerRef.current?.cancel();
		// The draft holds the complete params map and can shadow later edits.
		editor.timeline.discardPreviewForElement({ elementId: element.id });
		setSliderValue(null);
		editor.timeline.updateElements({
			updates: [
				{
					trackId,
					elementId: element.id,
					patch: {
						params: {
							...element.params,
							[paramKey]: nextValue,
							...(element.params["gyro.framingPreview"] === true && {
								"gyro.framingPreview": false,
							}),
						},
					},
				},
			],
		});
	};

	const preview = (nextValue: number) => {
		const clamped = Math.max(min, Math.min(max, snapToStep(nextValue, step)));
		pendingRef.current = clamped;
		setSliderValue(clamped);
		schedulerRef.current?.schedule(clamped);
	};

	const draft = usePropertyDraft({
		displayValue: formatNumberForDisplay({
			value: displayValue,
			fractionDigits,
		}),
		parse: (input) => {
			const parsed = Number.parseFloat(input);
			if (Number.isNaN(parsed)) return null;
			return Math.min(max, Math.max(min, snapToStep(parsed, step)));
		},
		onPreview: preview,
		onCommit: () => commit(pendingRef.current),
	});

	return (
		<SectionField label={label}>
			<div className="flex flex-col gap-1.5">
				<NumberField
					value={draft.displayValue}
					disabled={disabled}
					suffix={suffix ? ` ${suffix}` : undefined}
					scrubClamp={{ min, max }}
					onFocus={() => {
						pendingRef.current = value;
						draft.onFocus();
					}}
					onChange={draft.onChange}
					onBlur={draft.onBlur}
					onScrub={draft.scrubTo}
					onScrubEnd={draft.commitScrub}
					onReset={() => commit(defaultValue)}
					isDefault={storedValue === defaultValue}
				/>
				{showSlider && (
					<ValueSlider
						disabled={disabled}
						min={min}
						max={max}
						step={step}
						value={[displayValue]}
						onValueChange={([v]) => preview(v)}
						onValueCommit={([v]) => queueMicrotask(() => commit(v))}
					/>
				)}
			</div>
		</SectionField>
	);
}

function StabilizerTabContent({
	element,
	trackId,
	mediaAsset,
	inCameraStabilizer,
	isPanoramic,
	hasImu,
	hasQuaternions,
	detectedReadoutTime,
	detectedReadoutDirection,
	calibration,
	defaultSyncOffsetMs = 0,
	syncVideoTrack = 0,
	assetId,
	source,
	durationSeconds,
	fps,
	timeRangeUs,
}: {
	element: Element;
	trackId: string;
	mediaAsset?: Readonly<Record<string, unknown>>;
	inCameraStabilizer?: string;
	isPanoramic?: boolean;
	hasImu?: boolean;
	hasQuaternions?: boolean;
	detectedReadoutTime?: number;
	detectedReadoutDirection?: string;
	calibration?: DualLensCalibration;
	defaultSyncOffsetMs?: number;
	syncVideoTrack?: 0 | 1;
	assetId?: string;
	source?: MediaSource;
	durationSeconds?: number;
	fps?: number;
	timeRangeUs: readonly [number, number];
}) {
	const { editor, ui, t, capabilities } = usePluginHost();
	const fovProvider = capabilities.get("compute.gyro.fov/v1");
	const {
		Section,
		SectionHeader,
		SectionTitle,
		SectionContent,
		SectionFields,
		SectionField,
		Switch,
		Select,
		SelectTrigger,
		SelectValue,
		SelectContent,
		SelectItem,
	} = ui;

	const catalog = getActiveGyroMethodCatalog(mediaAsset);
	const enabled = getBool(element, "gyro.enabled", false);
	const modes = catalog.modes;
	const defaultMode = catalog.defaults.mode;
	const storedMode = getString(element, "gyro.mode", defaultMode);
	const requestedMode = modes.includes(storedMode as GyroProcessingMode)
		? storedMode
		: defaultMode;
	const causal = requestedMode === "online" || requestedMode === "semi-online";
	const fusionParamKey = causal
		? "gyro.onlineFusionMethod"
		: "gyro.fusionMethod";
	const smoothingParamKey = causal
		? "gyro.onlineSmoothingMethod"
		: "gyro.smoothingMethod";
	const gravityParamKey = causal
		? "gyro.onlineGravityAssist"
		: "gyro.gravityAssist";
	const smoothnessParamKey = causal
		? "gyro.onlineSmoothness"
		: "gyro.smoothness";
	const horizonLockParamKey = causal
		? "gyro.onlineHorizonLock"
		: "gyro.horizonLock";
	const horizonRollParamKey = causal
		? "gyro.onlineHorizonRoll"
		: "gyro.horizonRoll";
	const syncOffsetParamKey = causal
		? "gyro.onlineSyncOffset"
		: "gyro.syncOffset";
	const selection = resolveGyroMethodSelection(catalog, {
		mode: requestedMode,
		fusion: element.params[fusionParamKey],
		smoothing: element.params[smoothingParamKey],
		panoramic: isPanoramic === true,
	});
	const modeDefaults = catalog.defaults.byMode?.[selection.mode];
	const defaultFusionId = modeDefaults?.fusion ?? catalog.defaults.fusion;
	const defaultSmoothingId =
		isPanoramic === true
			? (modeDefaults?.panoramaSmoothing ?? catalog.defaults.panoramaSmoothing)
			: (modeDefaults?.smoothing ?? catalog.defaults.smoothing);
	const fusionMethod = selection.fusion;
	const fusionMethods = getAvailableGyroFusionMethods(
		selection.mode,
		mediaAsset,
	);
	const selectedFusion = fusionMethods.find(
		(method) => method.id === fusionMethod,
	);
	const gravityAssist = getBool(element, gravityParamKey, true);
	const gravityAssistAvailable =
		selectedFusion?.gravityAssist === true &&
		(selectedFusion.gravityAssistModes?.includes(selection.mode) ?? true);
	const quaternionOnly = hasQuaternions === true && hasImu === false;
	const effectiveMethod = selection.smoothing;
	const smoothingMethods = getAvailableGyroSmoothingMethods(
		selection.mode,
		isPanoramic === true,
		mediaAsset,
	);
	const smoothing = smoothingMethods.find(
		(method) => method.id === effectiveMethod,
	);
	const controls = smoothing?.controls;
	const defaultFixedFov =
		smoothing?.fixedViewFraming?.defaultFov ?? getNum(element, "gyro.fov", 1);
	const fixedViewAvailable =
		!isPanoramic &&
		selection.mode === "offline" &&
		Boolean(
			assetId &&
				source &&
				fovProvider &&
				(mediaAsset?.gyro as GyroMetadata | undefined)?.lensProfile &&
				smoothing?.fixedViewMethod,
		);
	const [choosingView, setChoosingView] = useState(false);
	const fixedView =
		fixedViewAvailable &&
		(choosingView || getBool(element, "gyro.fixedView", false));
	const perAxis = getBool(element, "gyro.perAxis", false);
	const dumpDebug = getBool(element, "gyro.dumpDebug", false);
	const rollingShutterEnabled = getBool(
		element,
		"gyro.rollingShutterEnabled",
		(detectedReadoutTime ?? 0) > 0,
	);
	const readoutDirection = getString(
		element,
		"gyro.frameReadoutDirection",
		"auto",
	);
	const [syncStatus, setSyncStatus] = useState<string>();
	const [syncing, setSyncing] = useState(false);
	const [syncResult, setSyncResult] = useState<StabilizerSyncResult>();
	const syncProvider = getGyroSyncProvider();
	const [readoutProposal, setReadoutProposal] = useState<{
		result: StabilizerReadoutResult;
		key: string;
	}>();
	const configuredReadout = getNum(element, "gyro.frameReadoutTime", -1);
	const activeReadout =
		configuredReadout >= 0 ? configuredReadout : (detectedReadoutTime ?? 0);
	const timingKey = JSON.stringify([
		assetId,
		element.id,
		selection.mode,
		fusionMethod,
		gravityAssist,
		readoutDirection,
		activeReadout,
		element.params[syncOffsetParamKey],
	]);
	const latestTiming = useRef(timingKey);
	latestTiming.current = timingKey;
	const latestParams = useRef(element.params);
	latestParams.current = element.params;
	const applySync = (
		result: StabilizerSyncResult,
		estimatedReadout?: number,
	) => {
		editor.timeline.updateElements({
			updates: [
				{
					trackId,
					elementId: element.id,
					patch: {
						params: {
							...latestParams.current,
							[syncOffsetParamKey]: result.offsetMs,
							...(!causal && { "gyro.syncDriftPpm": result.clockDriftPpm }),
							...(estimatedReadout !== undefined && {
								"gyro.frameReadoutTime": estimatedReadout,
								"gyro.rollingShutterEnabled": true,
							}),
						},
					},
				},
			],
		});
	};
	const runAutoSync = async (estimateReadout = false) => {
		if (!assetId || !source || !durationSeconds || !syncProvider) return;
		setReadoutProposal(undefined);
		setSyncing(true);
		setSyncStatus(t("plugin.gyro-stabilizer.sync.syncing"));
		try {
			const gyroMetadata = mediaAsset?.gyro as GyroMetadata | undefined;
			const input: GyroSyncInput = {
				assetId,
				source,
				hasImu: hasImu === true,
				imuTimestampsVideoRelative:
					gyroMetadata?.imuTimestampsVideoRelative === true,
				frameTimestampAnchor: gyroMetadata?.frameTimestampAnchor,
				videoFrameTimesUs: gyroMetadata?.videoFrameTimesUs,
				durationSeconds,
				fps: fps ?? 30,
				readoutTimeMs: activeReadout,
				initialOffsetMs: getNum(
					element,
					syncOffsetParamKey,
					defaultSyncOffsetMs,
				),
				readoutDirection:
					readoutDirection === "top-to-bottom" ||
					readoutDirection === "bottom-to-top" ||
					readoutDirection === "left-to-right" ||
					readoutDirection === "right-to-left"
						? readoutDirection
						: gyroMetadata?.frameReadoutDirection,
				fusion: selectedFusion && {
					mode: selection.mode,
					fusionMethod: selectedFusion.wasmMethod,
					gravityAssist,
				},
				allowClockDrift: !causal && hasImu === true,
				videoTrack: syncVideoTrack,
				calibration,
				texture: getGyroTexturePipeline(),
			};
			if (estimateReadout) {
				const result = await syncProvider.estimateReadout?.(input);
				if (!result || latestTiming.current !== timingKey) return;
				setReadoutProposal({ result, key: timingKey });
				setSyncStatus(undefined);
				return;
			}
			const result = await syncProvider.estimate(input);
			if (latestTiming.current !== timingKey) return;
			applySync(result);
			setSyncStatus(
				t("plugin.gyro-stabilizer.sync.result", {
					correction: result.offsetMs.toFixed(1),
					total: result.totalOffsetMs.toFixed(1),
					origin: result.timeOriginMs.toFixed(2),
					windows: result.syncPoints,
				}),
			);
			setSyncResult(result);
		} catch (error) {
			setSyncResult(undefined);
			setSyncStatus(
				error instanceof Error
					? error.message
					: t("plugin.gyro-stabilizer.sync.failed"),
			);
		} finally {
			setSyncing(false);
		}
	};

	const setEnabled = (checked: boolean) => {
		editor.timeline.discardPreviewForElement({ elementId: element.id });
		editor.timeline.updateElements({
			updates: [
				{
					trackId,
					elementId: element.id,
					patch: { params: { ...element.params, "gyro.enabled": checked } },
				},
			],
		});
	};

	const changeMethod = (
		targetField: "fusion" | "smoothing",
		nextValue: string,
	) => {
		const next = transitionGyroMethodSelection(
			{
				currentFusion: fusionMethod,
				currentSmoothing: effectiveMethod,
				targetField,
				nextValue,
				defaultFusion: defaultFusionId,
				defaultSmoothing: defaultSmoothingId,
			},
			catalog,
		);
		editor.timeline.updateElements({
			updates: [
				{
					trackId,
					elementId: element.id,
					patch: {
						params: {
							...element.params,
							[fusionParamKey]: next.fusion,
							[smoothingParamKey]: next.smoothing,
						},
					},
				},
			],
		});
	};

	return (
		<div className="flex flex-col">
			<Section collapsible sectionKey={`${element.id}:gyro-enable`}>
				<SectionHeader>
					<SectionTitle>
						{t("plugin.gyro-stabilizer.section.stabilization")}
					</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<SectionFields>
						{inCameraStabilizer && (
							<p className="text-xs text-muted-foreground px-2 pb-1">
								{t("plugin.gyro-stabilizer.field.in_camera_hint", {
									name: inCameraStabilizer,
								})}
							</p>
						)}
						<SectionField label={t("plugin.gyro-stabilizer.field.enable")}>
							<Switch
								checked={enabled}
								onCheckedChange={setEnabled}
								disabled={!!inCameraStabilizer}
							/>
						</SectionField>
						{enabled && modes.length > 1 && (
							<SectionField label={t("plugin.gyro-stabilizer.field.mode")}>
								<Select
									value={selection.mode}
									onValueChange={(next) => {
										editor.timeline.updateElements({
											updates: [
												{
													trackId,
													elementId: element.id,
													patch: {
														params: { ...element.params, "gyro.mode": next },
													},
												},
											],
										});
									}}
								>
									<SelectTrigger className="w-full">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{modes.map((mode) => (
											<SelectItem key={mode} value={mode}>
												{t(
													`plugin.gyro-stabilizer.mode.${mode.replace("-", "_")}`,
												)}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</SectionField>
						)}
					</SectionFields>
				</SectionContent>
			</Section>

			{enabled && (
				<>
					{!quaternionOnly && (
						<Section collapsible sectionKey={`${element.id}:gyro-fusion`}>
							<SectionHeader>
								<SectionTitle>
									{t("plugin.gyro-stabilizer.section.fusion_alt")}
								</SectionTitle>
							</SectionHeader>
							<SectionContent>
								<SectionFields>
									<SectionField
										label={t("plugin.gyro-stabilizer.field.method")}
									>
										<Select
											value={fusionMethod}
											onValueChange={(next) => changeMethod("fusion", next)}
										>
											<SelectTrigger className="w-full">
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												{fusionMethods.map((method) => (
													<SelectItem key={method.id} value={method.id}>
														{t(method.label)}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									</SectionField>
									{hasImu && gravityAssistAvailable && (
										<SectionField
											label={t("plugin.gyro-stabilizer.params.gravity_assist")}
										>
											<Switch
												checked={gravityAssist}
												onCheckedChange={(checked) => {
													editor.timeline.updateElements({
														updates: [
															{
																trackId,
																elementId: element.id,
																patch: {
																	params: {
																		...element.params,
																		[gravityParamKey]: checked,
																	},
																},
															},
														],
													});
												}}
											/>
										</SectionField>
									)}
								</SectionFields>
							</SectionContent>
						</Section>
					)}

					<Section collapsible sectionKey={`${element.id}:gyro-smoothing`}>
						<SectionHeader>
							<SectionTitle>
								{t("plugin.gyro-stabilizer.section.smoothing_alt")}
							</SectionTitle>
						</SectionHeader>
						<SectionContent>
							<SectionFields>
								<SectionField label={t("plugin.gyro-stabilizer.field.method")}>
									<Select
										value={effectiveMethod}
										onValueChange={(next) => changeMethod("smoothing", next)}
									>
										<SelectTrigger className="w-full">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											{smoothingMethods.map((method) => (
												<SelectItem key={method.id} value={method.id}>
													{t(method.label)}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</SectionField>
								{fixedViewAvailable && (
									<SectionField
										label={t("plugin.gyro-stabilizer.field.fixed_view")}
									>
										<Switch
											checked={fixedView}
											onCheckedChange={(checked) => {
												setChoosingView(checked);
												if (checked) return;
												editor.timeline.discardPreviewForElement({
													elementId: element.id,
												});
												editor.timeline.updateElements({
													updates: [
														{
															trackId,
															elementId: element.id,
															patch: {
																params: {
																	...element.params,
																	"gyro.fixedView": false,
																},
															},
														},
													],
												});
											}}
										/>
									</SectionField>
								)}
								{fixedView &&
									mediaAsset &&
									assetId &&
									source &&
									fovProvider && (
										<SectionField
											label={t("plugin.gyro-stabilizer.field.retained_view")}
										>
											<AutoFovControl
												provider={fovProvider}
												mediaAsset={mediaAsset}
												assetId={assetId}
												source={source}
												timeRangeUs={timeRangeUs}
												elementId={element.id}
												key={JSON.stringify([
													element.id,
													assetId,
													timeRangeUs,
													Object.entries(element.params).filter(
														([k]) =>
															![
																"gyro.fixedView",
																"gyro.fov",
																"gyro.lensCorrectionAmount",
																"gyro.framingPreview",
															].includes(k),
													),
												])}
												fovPresets={smoothing?.fixedViewFraming?.presets}
												fixedFov={
													getBool(element, "gyro.fixedView", false)
														? getNum(element, "gyro.fov", defaultFixedFov)
														: defaultFixedFov
												}
												fixedLensAmount={getNum(
													element,
													"gyro.lensCorrectionAmount",
													getBool(element, "gyro.fixedView", false) ? 0 : 1,
												)}
												elementParams={element.params}
												optimizeOnOpen={choosingView}
												onApplied={() => setChoosingView(false)}
												trackId={trackId}
											/>
										</SectionField>
									)}
								{controls?.includes("perAxis") && (
									<SectionField
										label={t("plugin.gyro-stabilizer.field.per_axis")}
									>
										<Switch
											checked={perAxis}
											onCheckedChange={(checked) => {
												editor.timeline.updateElements({
													updates: [
														{
															trackId,
															elementId: element.id,
															patch: {
																params: {
																	...element.params,
																	"gyro.perAxis": checked,
																},
															},
														},
													],
												});
											}}
										/>
									</SectionField>
								)}
								{perAxis && controls?.includes("perAxis") ? (
									<>
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey="gyro.smoothnessPitch"
											label={t("plugin.gyro-stabilizer.field.pitch")}
											min={0.001}
											max={1.0}
											step={0.001}
											defaultValue={0.5}
										/>
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey="gyro.smoothnessYaw"
											label={t("plugin.gyro-stabilizer.field.yaw")}
											min={0.001}
											max={1.0}
											step={0.001}
											defaultValue={0.5}
										/>
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey="gyro.smoothnessRoll"
											label={t("plugin.gyro-stabilizer.field.roll")}
											min={0.001}
											max={1.0}
											step={0.001}
											defaultValue={0.5}
										/>
									</>
								) : (
									!controls?.includes("fixed") && (
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey={smoothnessParamKey}
											label={t("plugin.gyro-stabilizer.field.smoothness")}
											min={0.001}
											max={1.0}
											step={0.001}
											defaultValue={causal ? 0.5 : 1.0}
										/>
									)
								)}
								{controls?.includes("horizon") && (
									<>
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey={horizonLockParamKey}
											label={t("plugin.gyro-stabilizer.field.lock_amount")}
											min={0}
											max={100}
											step={1}
											suffix="%"
											defaultValue={100}
										/>
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey={horizonRollParamKey}
											label={t("plugin.gyro-stabilizer.field.roll_offset")}
											min={-180}
											max={180}
											step={0.1}
											defaultValue={0}
										/>
									</>
								)}
								{controls?.includes("fixed") && (
									<>
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey="gyro.fixedRoll"
											label={t("plugin.gyro-stabilizer.field.fixed_roll")}
											min={-180}
											max={180}
											step={0.1}
											defaultValue={0}
										/>
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey="gyro.fixedPitch"
											label={t("plugin.gyro-stabilizer.field.fixed_pitch")}
											min={-90}
											max={90}
											step={0.1}
											defaultValue={0}
										/>
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey="gyro.fixedYaw"
											label={t("plugin.gyro-stabilizer.field.fixed_yaw")}
											min={-180}
											max={180}
											step={0.1}
											defaultValue={0}
										/>
									</>
								)}
								{controls?.includes("liveviewLimits") && (
									<>
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey="gyro.liveviewLimitPitch"
											label={t(
												"plugin.gyro-stabilizer.field.liveview_limit_pitch",
											)}
											min={0.5}
											max={45}
											step={0.5}
											defaultValue={5}
										/>
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey="gyro.liveviewLimitYaw"
											label={t(
												"plugin.gyro-stabilizer.field.liveview_limit_yaw",
											)}
											min={0.5}
											max={45}
											step={0.5}
											defaultValue={5}
										/>
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey="gyro.liveviewLimitRoll"
											label={t(
												"plugin.gyro-stabilizer.field.liveview_limit_roll",
											)}
											min={0.5}
											max={45}
											step={0.5}
											defaultValue={3}
										/>
									</>
								)}
							</SectionFields>
						</SectionContent>
					</Section>

					{!isPanoramic && (
						<Section collapsible sectionKey={`${element.id}:gyro-lens`}>
							<SectionHeader>
								<SectionTitle>
									{t("plugin.gyro-stabilizer.section.lens_alt")}
								</SectionTitle>
							</SectionHeader>
							<SectionContent>
								<SectionFields>
									{!fixedView && (
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey="gyro.fov"
											label={t("plugin.gyro-stabilizer.field.fov")}
											min={0.1}
											max={1.0}
											step={0.01}
											defaultValue={1.0}
										/>
									)}
									{!fixedView &&
										fovProvider &&
										selection.mode === "offline" &&
										assetId &&
										mediaAsset &&
										source &&
										timeRangeUs[0] < timeRangeUs[1] &&
										!Object.keys(element.animations ?? {}).some((key) =>
											key.startsWith("gyro."),
										) && (
											<AutoFovControl
												key={JSON.stringify([trackId, element.id, assetId])}
												provider={fovProvider}
												assetId={assetId}
												mediaAsset={mediaAsset}
												source={source}
												timeRangeUs={timeRangeUs}
												elementId={element.id}
												trackId={trackId}
											/>
										)}
									{!fixedView && (
										<StabilizerSliderField
											element={element}
											trackId={trackId}
											paramKey="gyro.lensCorrectionAmount"
											label={t("plugin.gyro-stabilizer.field.lens_correction")}
											min={0}
											max={1.0}
											step={0.01}
											defaultValue={1.0}
										/>
									)}
								</SectionFields>
							</SectionContent>
						</Section>
					)}

					<Section collapsible sectionKey={`${element.id}:gyro-advanced`}>
						<SectionHeader>
							<SectionTitle>
								{t("plugin.gyro-stabilizer.section.advanced")}
							</SectionTitle>
						</SectionHeader>
						<SectionContent>
							<SectionFields>
								<SectionField
									label={t("plugin.gyro-stabilizer.field.rolling_shutter")}
								>
									<Switch
										checked={rollingShutterEnabled}
										onCheckedChange={(checked) => {
											editor.timeline.updateElements({
												updates: [
													{
														trackId,
														elementId: element.id,
														patch: {
															params: {
																...element.params,
																"gyro.rollingShutterEnabled": checked,
															},
														},
													},
												],
											});
										}}
									/>
								</SectionField>
								<StabilizerSliderField
									element={element}
									trackId={trackId}
									paramKey="gyro.frameReadoutTime"
									label={t("plugin.gyro-stabilizer.field.frame_readout_time")}
									min={0}
									max={100}
									step={0.01}
									suffix="ms"
									defaultValue={-1}
									fallbackValue={detectedReadoutTime}
									showSlider={false}
									disabled={!rollingShutterEnabled}
								/>
								<SectionField
									label={t("plugin.gyro-stabilizer.field.readout_direction")}
								>
									<Select
										disabled={!rollingShutterEnabled}
										value={readoutDirection}
										onValueChange={(next) => {
											editor.timeline.updateElements({
												updates: [
													{
														trackId,
														elementId: element.id,
														patch: {
															params: {
																...element.params,
																"gyro.frameReadoutDirection": next,
															},
														},
													},
												],
											});
										}}
									>
										<SelectTrigger>
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="auto">
												{t("plugin.gyro-stabilizer.readout.auto", {
													detected:
														detectedReadoutDirection ??
														t("plugin.gyro-stabilizer.readout.top_to_bottom"),
												})}
											</SelectItem>
											<SelectItem value="top-to-bottom">
												{t("plugin.gyro-stabilizer.readout.top_to_bottom")}
											</SelectItem>
											<SelectItem value="bottom-to-top">
												{t("plugin.gyro-stabilizer.readout.bottom_to_top")}
											</SelectItem>
											<SelectItem value="left-to-right">
												{t("plugin.gyro-stabilizer.readout.left_to_right")}
											</SelectItem>
											<SelectItem value="right-to-left">
												{t("plugin.gyro-stabilizer.readout.right_to_left")}
											</SelectItem>
										</SelectContent>
									</Select>
								</SectionField>
								<StabilizerSliderField
									element={element}
									trackId={trackId}
									paramKey={syncOffsetParamKey}
									label={t("plugin.gyro-stabilizer.field.sync_offset")}
									min={-5000}
									max={5000}
									step={0.1}
									defaultValue={defaultSyncOffsetMs}
								/>
								{!causal && getNum(element, "gyro.syncDriftPpm", 0) !== 0 && (
									<StabilizerSliderField
										element={element}
										trackId={trackId}
										paramKey="gyro.syncDriftPpm"
										label={t("plugin.gyro-stabilizer.params.sync_drift")}
										min={-20_000}
										max={20_000}
										step={1}
										defaultValue={0}
									/>
								)}
								{syncProvider && (
									<div className="flex items-center gap-2">
										<button
											data-testid="gyro-auto-sync"
											type="button"
											disabled={!assetId || !source || syncing}
											onClick={() => void runAutoSync()}
											className="rounded border px-2 py-1 text-xs disabled:opacity-50"
										>
											{t("plugin.gyro-stabilizer.sync.auto")}
										</button>
										{syncStatus && (
											<span className="text-xs text-muted-foreground">
												{syncStatus}
											</span>
										)}
									</div>
								)}
								{syncProvider?.estimateReadout && hasImu && (
									<div className="space-y-1 text-xs">
										<button
											data-testid="gyro-estimate-readout"
											type="button"
											className="rounded border px-2 py-1 disabled:opacity-50"
											disabled={syncing || !assetId || !source}
											onClick={() => void runAutoSync(true)}
										>
											{t(
												activeReadout > 0
													? "plugin.gyro-stabilizer.sync.check_readout"
													: "plugin.gyro-stabilizer.sync.estimate_readout",
											)}
										</button>
										{readoutProposal?.key === timingKey && (
											<div className="flex flex-wrap items-center gap-2">
												<span data-testid="gyro-readout-result">
													{t("plugin.gyro-stabilizer.sync.readout_result", {
														readout:
															readoutProposal.result.readoutTimeMs.toFixed(2),
														offset: readoutProposal.result.offsetMs.toFixed(2),
														low: readoutProposal.result.readoutSupportMs[0].toFixed(
															2,
														),
														high: readoutProposal.result.readoutSupportMs[1].toFixed(
															2,
														),
													})}
												</span>
												{activeReadout <= 0 && (
													<button
														data-testid="gyro-apply-readout"
														type="button"
														className="rounded border px-2 py-1"
														onClick={() => {
															const result = readoutProposal.result;
															applySync(result, result.readoutTimeMs);
															setReadoutProposal(undefined);
															setSyncResult(result);
														}}
													>
														{t("plugin.gyro-stabilizer.sync.apply_readout")}
													</button>
												)}
											</div>
										)}
									</div>
								)}
								{syncProvider && syncResult && (
									<>
										<SyncCostChart result={syncResult} />
										{syncResult.curve.length > 0 && (
											<SyncCurveChart result={syncResult} />
										)}
									</>
								)}
								<SectionField
									label={t("plugin.gyro-stabilizer.field.dump_debug")}
								>
									<Switch
										checked={dumpDebug}
										onCheckedChange={(checked) => {
											editor.timeline.updateElements({
												updates: [
													{
														trackId,
														elementId: element.id,
														patch: {
															params: {
																...element.params,
																"gyro.dumpDebug": checked,
															},
														},
													},
												],
											});
										}}
									/>
								</SectionField>
							</SectionFields>
						</SectionContent>
					</Section>
				</>
			)}
		</div>
	);
}

export function stabilizerTab(ctx: PropertyTabContext): PluginPropertyTab {
	const element = ctx.element;
	const toUs = (ticks: number) =>
		Math.round((ctx.sourceTimeAtTimeline(ticks) * 1_000_000) / 120_000);
	const fromUs = toUs(element.startTime);
	const endUs = toUs(element.startTime + element.duration);
	return {
		id: "gyro-stabilizer",
		label: "plugin.gyro-stabilizer.tab.label",
		icon: <WavesIcon size={16} />,
		content: ({ trackId }) => (
			<StabilizerTabContent
				key={element.id}
				element={element}
				trackId={trackId}
				timeRangeUs={[Math.min(fromUs, endUs), Math.max(fromUs, endUs)]}
				mediaAsset={
					ctx.mediaAsset as Readonly<Record<string, unknown>> | undefined
				}
				inCameraStabilizer={
					(ctx.mediaAsset?.gyro as Record<string, unknown> | undefined)
						?.inCameraStabilizer as string | undefined
				}
				isPanoramic={!!ctx.mediaAsset?.panoramic}
				hasImu={
					(ctx.mediaAsset?.gyro as Record<string, unknown> | undefined)
						?.hasImu as boolean | undefined
				}
				hasQuaternions={
					(ctx.mediaAsset?.gyro as Record<string, unknown> | undefined)
						?.hasQuaternions as boolean | undefined
				}
				detectedReadoutTime={
					(ctx.mediaAsset?.gyro as Record<string, unknown> | undefined)
						?.frameReadoutTime as number | undefined
				}
				detectedReadoutDirection={
					(ctx.mediaAsset?.gyro as Record<string, unknown> | undefined)
						?.frameReadoutDirection as string | undefined
				}
				calibration={
					(ctx.mediaAsset?.gyro as Record<string, unknown> | undefined)
						?.dualLensCalibration as DualLensCalibration | undefined
				}
				defaultSyncOffsetMs={
					(ctx.mediaAsset?.gyro as Record<string, unknown> | undefined)
						?.defaultSyncOffsetMs as number | undefined
				}
				syncVideoTrack={
					(ctx.mediaAsset?.gyro as Record<string, unknown> | undefined)
						?.syncVideoTrack as 0 | 1 | undefined
				}
				assetId={
					typeof ctx.mediaAsset?.id === "string" ? ctx.mediaAsset.id : undefined
				}
				source={ctx.mediaAsset?.source as MediaSource | undefined}
				durationSeconds={
					typeof ctx.mediaAsset?.duration === "number"
						? ctx.mediaAsset.duration
						: undefined
				}
				fps={
					typeof ctx.mediaAsset?.fps === "number"
						? ctx.mediaAsset.fps
						: undefined
				}
			/>
		),
	};
}
