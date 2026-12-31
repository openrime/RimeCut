"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import type { GaugeElement, VideoElement } from "@/lib/timeline";
import {
	DEFAULT_MOTION_ATTITUDE_PROPS,
	MOTION_OBSERVER_ZOOM_MIN,
	MOTION_OBSERVER_ZOOM_MAX,
	hasMotionAttitudeData,
	replaceLegacyGlobe,
	resolveMotionAttitudeProps,
	type MotionAttitudeProps,
} from "@/lib/gauge/motion-attitude";
import {
	getMotionGaugeStatus,
	subscribeMotionGaugeStatus,
} from "@/services/renderer/motion-gauge";
import { Button } from "@/components/ui/button";
import { NumberField } from "@/components/ui/number-field";
import { ColorPicker } from "@/components/ui/color-picker";
import { Switch } from "@/components/ui/switch";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	Section,
	SectionContent,
	SectionField,
	SectionFields,
	SectionHeader,
	SectionTitle,
} from "@/components/section";

export function LegacyGlobeNotice({
	element,
	trackId,
}: {
	element: GaugeElement;
	trackId: string;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const [busy, setBusy] = useState(false);
	const mutate = async (replace: boolean) => {
		setBusy(true);
		try {
			if (replace) {
				await editor.timeline.updateElements({
					updates: [
						{
							trackId,
							elementId: element.id,
							patch: replaceLegacyGlobe(element),
						},
					],
				});
			} else {
				await editor.timeline.deleteElements({
					elements: [{ trackId, elementId: element.id }],
				});
			}
		} catch (error) {
			console.error("Timeline mutation failed:", error);
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="space-y-3 p-3">
			<p
				role="status"
				className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs leading-relaxed"
			>
				{t("gauge.motion.legacyNotice" as never)}
			</p>
			<Button
				size="sm"
				className="w-full"
				disabled={busy}
				onClick={() => void mutate(true)}
			>
				{t("gauge.motion.replace" as never)}
			</Button>
			<Button
				size="sm"
				variant="outline"
				className="w-full"
				disabled={busy}
				onClick={() => void mutate(false)}
			>
				{t("gauge.motion.delete" as never)}
			</Button>
		</div>
	);
}

export function MotionAttitudeEditor({
	element,
	trackId,
	relative = false,
}: {
	element: GaugeElement;
	trackId: string;
	relative?: boolean;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const [draft, setDraft] = useState(() =>
		resolveMotionAttitudeProps(element.props),
	);
	const latest = useRef(draft);
	const hasPreview = useRef(false);
	const wheelTimer = useRef<number | undefined>(undefined);
	const pointers = useRef(new Map<number, { x: number; y: number }>());
	const orbit = useRef<{
		x: number;
		y: number;
		yaw: number;
		pitch: number;
	} | null>(null);
	const pinch = useRef<{ distance: number; zoom: number } | null>(null);
	const [, setRevision] = useState(0);

	useEffect(() => {
		if (hasPreview.current) return;
		latest.current = resolveMotionAttitudeProps(element.props);
		setDraft(latest.current);
	}, [element.props]);

	useEffect(() => {
		const refresh = () => setRevision((value) => value + 1);
		const subscriptions = [
			editor.timeline.subscribe(refresh),
			editor.media.subscribe(refresh),
			editor.playback.onUpdate(refresh),
			editor.playback.onSeek(refresh),
			subscribeMotionGaugeStatus(refresh),
		];
		return () => {
			for (const unsubscribe of subscriptions) unsubscribe();
		};
	}, [editor]);

	const commit = useCallback(() => {
		clearTimeout(wheelTimer.current);
		wheelTimer.current = undefined;
		if (!hasPreview.current) return;
		hasPreview.current = false;
		void editor.timeline.commitPreview().catch((error) => {
			editor.timeline.discardPreview();
			console.error("Timeline mutation failed:", error);
		});
	}, [editor]);

	useEffect(() => () => commit(), [commit]);

	const preview = (patch: Partial<MotionAttitudeProps>) => {
		const next = resolveMotionAttitudeProps({ ...latest.current, ...patch });
		if (
			Object.keys(next).every(
				(key) =>
					next[key as keyof MotionAttitudeProps] ===
					latest.current[key as keyof MotionAttitudeProps],
			)
		)
			return;
		latest.current = next;
		hasPreview.current = true;
		setDraft(next);
		editor.timeline.previewElements({
			updates: [
				{
					trackId,
					elementId: element.id,
					updates: { props: { ...element.props, ...next } },
				},
			],
		});
	};
	const change = (patch: Partial<MotionAttitudeProps>) => {
		preview(patch);
		commit();
	};
	const updateObserverValue = (
		key: "observerYaw" | "observerPitch" | "observerZoom",
		value: number,
	) => {
		if (key === "observerYaw") preview({ observerYaw: value });
		else if (key === "observerPitch") preview({ observerPitch: value });
		else preview({ observerZoom: value });
	};
	const updateAxisColor = (
		axis: "X" | "Y" | "Z",
		value: string,
		isFinal: boolean,
	) => {
		const color = `#${value}`;
		const update = isFinal ? change : preview;
		if (axis === "X") update({ axisXColor: color });
		else if (axis === "Y") update({ axisYColor: color });
		else update({ axisZColor: color });
	};
	const updateAxisVisibility = (axis: "X" | "Y" | "Z", visible: boolean) => {
		if (axis === "X") change({ showX: visible });
		else if (axis === "Y") change({ showY: visible });
		else change({ showZ: visible });
	};
	const axes = [
		{ axis: "X", color: draft.axisXColor, visible: draft.showX },
		{ axis: "Y", color: draft.axisYColor, visible: draft.showY },
		{ axis: "Z", color: draft.axisZColor, visible: draft.showZ },
	] as const;

	// Read current tracks on every notification; source selection never writes video params.
	const tracks = editor.scenes.getActiveSceneOrNull()?.tracks;
	const videos = tracks
		? [tracks.main, ...tracks.overlay].flatMap((track) =>
				track.elements.filter(
					(item): item is VideoElement => item.type === "video",
				),
			)
		: [];
	const source = videos.find((video) => video.id === element.sourceElementId);
	const asset = editor.media
		.getAssets()
		.find((item) => item.id === source?.mediaId);
	const time = editor.playback.getCurrentTime();
	const serviceStatus = getMotionGaugeStatus(element.id);
	const status = !element.sourceElementId
		? "noSource"
		: !source || !asset
			? "missingSource"
			: time < source.startTime || time >= source.startTime + source.duration
				? "outOfRange"
				: !hasMotionAttitudeData(asset)
					? "noData"
					: relative && source.params["gyro.enabled"] !== true
						? "stabilizationDisabled"
						: serviceStatus?.reason === "stabilization-disabled"
							? "stabilizationDisabled"
							: serviceStatus?.reason === "missing-correction"
								? "missingCorrection"
								: serviceStatus?.reason === "no-data"
									? "noData"
									: serviceStatus?.reason === "unknown-frame"
										? "unknownFrame"
										: serviceStatus?.reason === "out-of-range"
											? "outOfRange"
											: serviceStatus?.reason
												? "unavailable"
												: serviceStatus?.sourceTimeUs === undefined
													? "loading"
													: relative
														? "relativeReady"
														: "ready";

	const endGesture = (event: React.PointerEvent<HTMLButtonElement>) => {
		if (!pointers.current.delete(event.pointerId)) return;
		if (event.currentTarget.hasPointerCapture(event.pointerId))
			event.currentTarget.releasePointerCapture(event.pointerId);
		if (pointers.current.size === 1) {
			const point = [...pointers.current.values()][0];
			orbit.current = {
				...point,
				yaw: latest.current.observerYaw,
				pitch: latest.current.observerPitch,
			};
			pinch.current = null;
		} else if (pointers.current.size === 0) {
			orbit.current = null;
			pinch.current = null;
			commit();
		}
	};

	return (
		<div className="space-y-3 p-3">
			<Section collapsible sectionKey={`${element.id}:motion-source`}>
				<SectionHeader>
					<SectionTitle>
						{t(
							(relative
								? "gauge.motion.relativeTitle"
								: "gauge.motion.title") as never,
						)}
					</SectionTitle>
				</SectionHeader>
				<SectionContent className="space-y-2">
					<label className="text-xs" htmlFor={`${element.id}-source`}>
						{t("gauge.motion.source" as never)}
					</label>
					<Select
						value={element.sourceElementId ?? "none"}
						onValueChange={(id) => {
							commit();
							const video = videos.find((item) => item.id === id);
							void editor.timeline
								.updateElements({
									updates: [
										{
											trackId,
											elementId: element.id,
											patch: {
												sourceElementId: video?.id,
												mediaId: video?.mediaId,
											},
										},
									],
								})
								.catch((error) =>
									console.error("Timeline mutation failed:", error),
								);
						}}
					>
						<SelectTrigger id={`${element.id}-source`} className="h-8 text-xs">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="none">
								{t("gauge.motion.noSource" as never)}
							</SelectItem>
							{element.sourceElementId && !source && (
								<SelectItem value={element.sourceElementId} disabled>
									{t("gauge.motion.missingSource" as never)}
								</SelectItem>
							)}
							{videos.map((video) => (
								<SelectItem key={video.id} value={video.id}>
									{video.name} · {video.id}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<p
						role="status"
						data-testid="motion-gauge-status"
						data-state={status}
						className="rounded border border-border bg-muted/30 px-2 py-1.5 text-[11px] text-muted-foreground"
					>
						{t(`gauge.motion.${status}` as never)}
					</p>
					<p className="text-[11px] leading-relaxed text-muted-foreground">
						{t(
							(relative
								? "gauge.motion.relativeReferenceFrame"
								: "gauge.motion.referenceFrame") as never,
						)}
					</p>
				</SectionContent>
			</Section>

			<Section
				collapsible
				defaultOpen
				sectionKey={`${element.id}:motion-observer`}
			>
				<SectionHeader
					actions={
						<Button
							size="sm"
							variant="ghost"
							onClick={() =>
								change({
									observerYaw: DEFAULT_MOTION_ATTITUDE_PROPS.observerYaw,
									observerPitch: DEFAULT_MOTION_ATTITUDE_PROPS.observerPitch,
									observerZoom: DEFAULT_MOTION_ATTITUDE_PROPS.observerZoom,
								})
							}
						>
							{t("gauge.motion.reset" as never)}
						</Button>
					}
				>
					<SectionTitle>{t("gauge.motion.observer" as never)}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<button
						type="button"
						aria-label={t("gauge.motion.observer" as never)}
						className="mb-3 flex min-h-36 w-full touch-none cursor-grab select-none flex-col items-center justify-center gap-2 rounded-md border border-border bg-muted/30 p-3 text-center outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
						onPointerDown={(event) => {
							if (event.button !== 0) return;
							if (pointers.current.size === 0) commit();
							event.currentTarget.setPointerCapture(event.pointerId);
							pointers.current.set(event.pointerId, {
								x: event.clientX,
								y: event.clientY,
							});
							if (pointers.current.size === 1)
								orbit.current = {
									x: event.clientX,
									y: event.clientY,
									yaw: latest.current.observerYaw,
									pitch: latest.current.observerPitch,
								};
							if (pointers.current.size === 2) {
								const [a, b] = [...pointers.current.values()];
								pinch.current = {
									distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
									zoom: latest.current.observerZoom,
								};
							}
						}}
						onPointerMove={(event) => {
							if (!pointers.current.has(event.pointerId)) return;
							pointers.current.set(event.pointerId, {
								x: event.clientX,
								y: event.clientY,
							});
							if (pointers.current.size === 2 && pinch.current) {
								const [a, b] = [...pointers.current.values()];
								preview({
									observerZoom:
										(pinch.current.zoom * Math.hypot(a.x - b.x, a.y - b.y)) /
										pinch.current.distance,
								});
							} else if (pointers.current.size === 1 && orbit.current) {
								preview({
									observerYaw:
										orbit.current.yaw + (event.clientX - orbit.current.x) * 0.5,
									observerPitch:
										orbit.current.pitch -
										(event.clientY - orbit.current.y) * 0.5,
								});
							}
						}}
						onPointerUp={endGesture}
						onPointerCancel={endGesture}
						onLostPointerCapture={endGesture}
						onWheel={(event) => {
							event.preventDefault();
							preview({
								observerZoom:
									latest.current.observerZoom - event.deltaY * 0.0015,
							});
							clearTimeout(wheelTimer.current);
							wheelTimer.current = window.setTimeout(commit, 180);
						}}
						onKeyDown={(event) => {
							const delta = event.shiftKey ? 10 : 1;
							const patch =
								event.key === "ArrowLeft"
									? { observerYaw: latest.current.observerYaw - delta }
									: event.key === "ArrowRight"
										? { observerYaw: latest.current.observerYaw + delta }
										: event.key === "ArrowUp"
											? { observerPitch: latest.current.observerPitch + delta }
											: event.key === "ArrowDown"
												? {
														observerPitch: latest.current.observerPitch - delta,
													}
												: event.key === "+" || event.key === "="
													? { observerZoom: latest.current.observerZoom + 0.05 }
													: event.key === "-"
														? {
																observerZoom:
																	latest.current.observerZoom - 0.05,
															}
														: null;
							if (patch) {
								event.preventDefault();
								change(patch);
							}
						}}
					>
						<svg
							aria-hidden="true"
							viewBox="0 0 160 70"
							className="h-12 w-full max-w-52 overflow-visible"
						>
							<g
								transform={`translate(80 35) rotate(${-draft.observerYaw}) scale(${draft.observerZoom} ${draft.observerZoom * Math.cos((draft.observerPitch * Math.PI) / 180)})`}
							>
								{draft.showX && (
									<line
										x1="0"
										y1="0"
										x2="53"
										y2="0"
										stroke={draft.axisXColor}
										strokeWidth="3"
										strokeLinecap="round"
									/>
								)}
								{draft.showY && (
									<line
										x1="0"
										y1="0"
										x2="-35"
										y2="25"
										stroke={draft.axisYColor}
										strokeWidth="3"
										strokeLinecap="round"
									/>
								)}
								{draft.showZ && (
									<line
										x1="0"
										y1="0"
										x2="0"
										y2="-30"
										stroke={draft.axisZColor}
										strokeWidth="3"
										strokeLinecap="round"
									/>
								)}
								{draft.showLabels && draft.showX && (
									<text
										x="60"
										y="4"
										fill={draft.axisXColor}
										fontSize="10"
										fontWeight="700"
									>
										X
									</text>
								)}
								{draft.showLabels && draft.showY && (
									<text
										x="-47"
										y="31"
										fill={draft.axisYColor}
										fontSize="10"
										fontWeight="700"
									>
										Y
									</text>
								)}
								{draft.showLabels && draft.showZ && (
									<text
										x="0"
										y="-36"
										fill={draft.axisZColor}
										fontSize="10"
										fontWeight="700"
										textAnchor="middle"
									>
										Z
									</text>
								)}
								{draft.centerShape === "sphere" ? (
									<circle r="9" fill="currentColor" fillOpacity=".8" />
								) : draft.centerShape === "cube" ? (
									<rect
										x="-7"
										y="-7"
										width="14"
										height="14"
										rx="2"
										fill="currentColor"
										fillOpacity=".8"
									/>
								) : (
									<path
										d="M-11 5V-1c0-8 5-13 11-13s11 5 11 13v6H6V0H-6v5Z"
										fill="currentColor"
										fillOpacity=".8"
									/>
								)}
							</g>
							{draft.showOutputDirection && (
								<path
									d="M80 60V49m0-5v-7m0-4 3 5h-6l3-5"
									fill="none"
									stroke="currentColor"
									strokeWidth="1.5"
									strokeLinecap="round"
									strokeLinejoin="round"
									strokeDasharray="3 2"
								/>
							)}
						</svg>
						<span aria-hidden="true" className="font-mono text-xs tabular-nums">
							{draft.observerYaw.toFixed(1)}° / {draft.observerPitch.toFixed(1)}
							° / {draft.observerZoom.toFixed(2)}×
						</span>
						<span className="text-[11px] leading-relaxed text-muted-foreground">
							{t("gauge.motion.dragHint" as never)}
						</span>
					</button>
					<SectionFields>
						{(["observerYaw", "observerPitch", "observerZoom"] as const).map(
							(key) => (
								<SectionField
									key={key}
									label={t(`gauge.motion.${key}` as never)}
								>
									<NumberField
										aria-label={t(`gauge.motion.${key}` as never)}
										value={draft[key]}
										suffix={key === "observerZoom" ? "×" : "°"}
										min={
											key === "observerZoom"
												? MOTION_OBSERVER_ZOOM_MIN
												: key === "observerPitch"
													? -89
													: -180
										}
										max={
											key === "observerZoom"
												? MOTION_OBSERVER_ZOOM_MAX
												: key === "observerPitch"
													? 89
													: 180
										}
										step={key === "observerZoom" ? 0.05 : 1}
										onChange={(event) => {
											const value = Number(event.target.value);
											if (Number.isFinite(value))
												updateObserverValue(key, value);
										}}
										onBlur={commit}
										onScrub={(value) => updateObserverValue(key, value)}
										onScrubEnd={commit}
									/>
								</SectionField>
							),
						)}
					</SectionFields>
				</SectionContent>
			</Section>

			<Section
				collapsible
				defaultOpen
				sectionKey={`${element.id}:motion-appearance`}
			>
				<SectionHeader>
					<SectionTitle>{t("gauge.motion.appearance" as never)}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<SectionFields>
						{axes.map(({ axis, color, visible }) => (
							<SectionField
								key={axis}
								label={t(`gauge.motion.show${axis}` as never)}
							>
								<div className="flex items-center justify-end gap-2">
									<fieldset
										className="min-w-0 border-0 p-0"
										aria-label={t(`gauge.motion.axis${axis}Color` as never)}
									>
										<ColorPicker
											value={color.slice(1).toUpperCase()}
											onChange={(value) => updateAxisColor(axis, value, false)}
											onChangeEnd={(value) =>
												updateAxisColor(axis, value, true)
											}
										/>
									</fieldset>
									<Switch
										aria-label={t(`gauge.motion.show${axis}` as never)}
										checked={visible}
										onCheckedChange={(value) =>
											updateAxisVisibility(axis, value)
										}
									/>
								</div>
							</SectionField>
						))}
						<SectionField label={t("gauge.motion.showLabels" as never)}>
							<Switch
								aria-label={t("gauge.motion.showLabels" as never)}
								checked={draft.showLabels}
								onCheckedChange={(showLabels) => change({ showLabels })}
							/>
						</SectionField>
						<SectionField label={t("gauge.motion.centerShape" as never)}>
							<Select
								value={draft.centerShape}
								onValueChange={(centerShape) =>
									change({
										centerShape:
											centerShape === "helmet"
												? "helmet"
												: centerShape === "cube"
													? "cube"
													: "sphere",
									})
								}
							>
								<SelectTrigger
									aria-label={t("gauge.motion.centerShape" as never)}
									className="h-8"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{(["sphere", "cube", "helmet"] as const).map((shape) => (
										<SelectItem key={shape} value={shape}>
											{t(`gauge.motion.${shape}` as never)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</SectionField>
						{!relative && (
							<SectionField
								label={t("gauge.motion.showOutputDirection" as never)}
							>
								<Switch
									aria-label={t("gauge.motion.showOutputDirection" as never)}
									checked={draft.showOutputDirection}
									onCheckedChange={(showOutputDirection) =>
										change({ showOutputDirection })
									}
								/>
							</SectionField>
						)}
					</SectionFields>
				</SectionContent>
			</Section>
		</div>
	);
}
