"use client";

import { useRef, useState } from "react";
import type { PluginPropertyTab, PropertyTabContext } from "@rimecut/api";
import {
	usePluginHost,
	usePropertyDraft,
	formatNumberForDisplay,
	getFractionDigitsForStep,
	snapToStep,
} from "@rimecut/api/react";
import { ScanEyeIcon, LockIcon, UnlockIcon, Trash2Icon } from "lucide-react";
import type { TrackingMarker, TrackingRegion } from "./types";
import { getTrackingCapabilityMenuOptions } from "./capability-method";

type Element = { id: string; params: Record<string, unknown> };

function getNum(element: Element, key: string, fallback: number): number {
	const v = element.params[key];
	return typeof v === "number" ? v : fallback;
}

function getString(element: Element, key: string, fallback: string): string {
	const v = element.params[key];
	return typeof v === "string" ? v : fallback;
}

function getMarkers(element: Element): TrackingMarker[] {
	const v = element.params["tracking.markersList"];
	if (typeof v === "string") {
		try {
			return JSON.parse(v);
		} catch {
			return [];
		}
	}
	return [];
}

function getRegions(element: Element): TrackingRegion[] {
	const v = element.params["tracking.regionsList"];
	if (typeof v === "string") {
		try {
			return JSON.parse(v);
		} catch {
			return [];
		}
	}
	return [];
}

function TrackingSliderField({
	element,
	trackId,
	label,
	paramKey,
	min,
	max,
	step,
	suffix,
	defaultValue,
}: {
	element: Element;
	trackId: string;
	label: string;
	paramKey: string;
	min: number;
	max: number;
	step: number;
	suffix?: string;
	defaultValue: number;
}) {
	const { editor, ui } = usePluginHost();
	const { SectionField, NumberField, Slider } = ui;

	const value = getNum(element, paramKey, defaultValue);
	const fractionDigits = getFractionDigitsForStep(step);
	const pendingRef = useRef(value);
	const [sliderValue, setSliderValue] = useState<number | null>(null);
	const displayValue = sliderValue ?? value;

	const commit = (nextValue: number) => {
		setSliderValue(null);
		editor.timeline.updateElements({
			updates: [
				{
					trackId,
					elementId: element.id,
					patch: { params: { ...element.params, [paramKey]: nextValue } },
				},
			],
		});
	};

	const preview = (nextValue: number) => {
		const clamped = Math.max(min, Math.min(max, snapToStep(nextValue, step)));
		pendingRef.current = clamped;
		setSliderValue(clamped);
		editor.timeline.previewElements({
			updates: [
				{
					trackId,
					elementId: element.id,
					updates: { params: { ...element.params, [paramKey]: clamped } },
				},
			],
		});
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
					isDefault={displayValue === defaultValue}
				/>
				<Slider
					min={min}
					max={max}
					step={step}
					value={[displayValue]}
					onValueChange={([v]) => preview(v)}
					onPointerUp={() => commit(pendingRef.current)}
				/>
			</div>
		</SectionField>
	);
}

function MarkerItem({
	marker,
	selected,
	lockLabel,
	unlockLabel,
	deleteLabel,
	onSelect,
	onToggleLock,
	onDelete,
}: {
	marker: TrackingMarker;
	selected: boolean;
	lockLabel: string;
	unlockLabel: string;
	deleteLabel: string;
	onSelect: () => void;
	onToggleLock: () => void;
	onDelete: () => void;
}) {
	const toggleLockLabel = marker.locked ? unlockLabel : lockLabel;
	return (
		// biome-ignore lint/a11y/useSemanticElements: nested lock/delete buttons require a non-button container.
		<div
			className={`flex items-center gap-1.5 px-2 py-1 rounded cursor-pointer text-xs ${selected ? "bg-accent" : "hover:bg-accent/50"}`}
			role="button"
			tabIndex={0}
			onClick={onSelect}
			onKeyDown={(event) => {
				if (event.key === "Enter" || event.key === " ") onSelect();
			}}
		>
			<span style={{ color: marker.color }}>●</span>
			<span className="flex-1 truncate">{marker.id}</span>
			<span className="text-muted-foreground tabular-nums">
				({marker.position.x.toFixed(2)}, {marker.position.y.toFixed(2)})
			</span>
			<button
				type="button"
				className="p-0.5 hover:bg-accent rounded"
				aria-label={toggleLockLabel}
				title={toggleLockLabel}
				onClick={(event) => {
					event.stopPropagation();
					onToggleLock();
				}}
			>
				{marker.locked ? <LockIcon size={12} /> : <UnlockIcon size={12} />}
			</button>
			<button
				type="button"
				className="p-0.5 hover:bg-destructive/20 hover:text-destructive rounded"
				aria-label={deleteLabel}
				title={deleteLabel}
				onClick={(event) => {
					event.stopPropagation();
					onDelete();
				}}
			>
				<Trash2Icon size={12} />
			</button>
		</div>
	);
}

function RegionItem({
	region,
	selected,
	lockLabel,
	unlockLabel,
	deleteLabel,
	onSelect,
	onToggleLock,
	onDelete,
}: {
	region: TrackingRegion;
	selected: boolean;
	lockLabel: string;
	unlockLabel: string;
	deleteLabel: string;
	onSelect: () => void;
	onToggleLock: () => void;
	onDelete: () => void;
}) {
	const { bbox } = region;
	const toggleLockLabel = region.locked ? unlockLabel : lockLabel;
	return (
		// biome-ignore lint/a11y/useSemanticElements: nested lock/delete buttons require a non-button container.
		<div
			className={`flex items-center gap-1.5 px-2 py-1 rounded cursor-pointer text-xs ${selected ? "bg-accent" : "hover:bg-accent/50"}`}
			role="button"
			tabIndex={0}
			onClick={onSelect}
			onKeyDown={(event) => {
				if (event.key === "Enter" || event.key === " ") onSelect();
			}}
		>
			<span style={{ color: region.color }}>■</span>
			<span className="flex-1 truncate">
				{region.label ? `${region.label} (${region.id})` : region.id}
			</span>
			<span className="text-muted-foreground tabular-nums">
				({bbox.x.toFixed(2)}, {bbox.y.toFixed(2)}, {bbox.width.toFixed(2)}x
				{bbox.height.toFixed(2)})
			</span>
			<button
				type="button"
				className="p-0.5 hover:bg-accent rounded"
				aria-label={toggleLockLabel}
				title={toggleLockLabel}
				onClick={(event) => {
					event.stopPropagation();
					onToggleLock();
				}}
			>
				{region.locked ? <LockIcon size={12} /> : <UnlockIcon size={12} />}
			</button>
			<button
				type="button"
				className="p-0.5 hover:bg-destructive/20 hover:text-destructive rounded"
				aria-label={deleteLabel}
				title={deleteLabel}
				onClick={(event) => {
					event.stopPropagation();
					onDelete();
				}}
			>
				<Trash2Icon size={12} />
			</button>
		</div>
	);
}

function TrackingTabContent({
	element,
	trackId,
}: {
	element: Element;
	trackId: string;
}) {
	const { editor, ui, t, capabilities } = usePluginHost();
	const {
		Section,
		SectionHeader,
		SectionTitle,
		SectionContent,
		SectionFields,
		SectionField,
		Select,
		SelectTrigger,
		SelectValue,
		SelectContent,
		SelectItem,
	} = ui;
	const [selectedId, setSelectedId] = useState<string | null>(null);

	const capabilityMenuOptions = getTrackingCapabilityMenuOptions(capabilities);
	const providerMenuOptions = capabilityMenuOptions;
	const markers = getMarkers(element);
	const regions = getRegions(element);
	const currentModel = getString(element, "tracking.model", "lk");
	const isRegionModel = providerMenuOptions.some(
		(option) =>
			option.algorithmId === currentModel && option.targetKind === "region",
	);
	const lockLabel = t("plugin.tracking.action.lock");
	const unlockLabel = t("plugin.tracking.action.unlock");
	const deleteLabel = t("plugin.tracking.action.delete");

	const updateParams = (patch: Record<string, unknown>) => {
		editor.timeline.updateElements({
			updates: [
				{
					trackId,
					elementId: element.id,
					patch: { params: { ...element.params, ...patch } },
				},
			],
		});
	};

	const deleteMarker = (id: string) => {
		const next = markers.filter((m) => m.id !== id);
		updateParams({
			"tracking.markersList": JSON.stringify(next),
			"tracking.markers": next.length,
		});
		if (selectedId === id) setSelectedId(null);
	};

	const deleteRegion = (id: string) => {
		const next = regions.filter((r) => r.id !== id);
		updateParams({
			"tracking.regionsList": JSON.stringify(next),
			"tracking.regions": next.length,
		});
		if (selectedId === id) setSelectedId(null);
	};

	const toggleMarkerLock = (id: string) => {
		const next = markers.map((m) =>
			m.id === id ? { ...m, locked: !m.locked } : m,
		);
		updateParams({ "tracking.markersList": JSON.stringify(next) });
	};

	const toggleRegionLock = (id: string) => {
		const next = regions.map((r) =>
			r.id === id ? { ...r, locked: !r.locked } : r,
		);
		updateParams({ "tracking.regionsList": JSON.stringify(next) });
	};

	const clearAll = () => {
		// First: drop keyframes + tracking-store history (host owns these).
		// Order matters — do this BEFORE zeroing markersList/regionsList so
		// the host can still enumerate marker/region IDs from element params
		// to know which store entries to wipe.
		const cleared = editor.tracking.clearTrackingData({
			trackId,
			elementId: element.id,
		});
		// Then: drop the plugin's own marker/region definitions.
		updateParams({
			"tracking.markersList": "[]",
			"tracking.regionsList": "[]",
			"tracking.markers": 0,
			"tracking.regions": 0,
		});
		setSelectedId(null);
		console.log(
			`[tracking] cleared: markers/regions dropped, ${cleared.keyframesRemoved} keyframes removed`,
		);
	};

	const hasTargets = markers.length > 0 || regions.length > 0;

	return (
		<div className="flex flex-col">
			{/* ── Model ── */}
			<Section collapsible sectionKey={`${element.id}:tracking-model`}>
				<SectionHeader>
					<SectionTitle>{t("plugin.tracking.section.algorithm")}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<SectionFields>
						<SectionField label={t("plugin.tracking.field.model")}>
							<Select
								value={currentModel}
								onValueChange={(v) => updateParams({ "tracking.model": v })}
							>
								<SelectTrigger
									className="w-full"
									data-testid="tracking-model-select"
									data-tracking-model={currentModel}
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{providerMenuOptions.map((option) => (
										<SelectItem
											key={option.algorithmId}
											value={option.algorithmId}
											data-testid={`tracking-model-option-${option.algorithmId}`}
										>
											{t(option.label)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</SectionField>
					</SectionFields>
				</SectionContent>
			</Section>

			{/* ── Markers / Regions ── */}
			<Section collapsible sectionKey={`${element.id}:tracking-markers`}>
				<SectionHeader>
					<SectionTitle>
						{isRegionModel
							? t("plugin.tracking.section.regions")
							: t("plugin.tracking.section.markers")}
					</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<div className="flex flex-col gap-1">
						<p className="text-xs text-muted-foreground px-2 pb-1">
							{isRegionModel
								? t("plugin.tracking.field.marker_hint_yolo")
								: t("plugin.tracking.field.marker_hint_lk")}
						</p>

						{!isRegionModel &&
							markers.map((m) => (
								<MarkerItem
									key={m.id}
									marker={m}
									selected={selectedId === m.id}
									lockLabel={lockLabel}
									unlockLabel={unlockLabel}
									deleteLabel={deleteLabel}
									onSelect={() => setSelectedId(m.id)}
									onToggleLock={() => toggleMarkerLock(m.id)}
									onDelete={() => deleteMarker(m.id)}
								/>
							))}
						{isRegionModel &&
							regions.map((r) => (
								<RegionItem
									key={r.id}
									region={r}
									selected={selectedId === r.id}
									lockLabel={lockLabel}
									unlockLabel={unlockLabel}
									deleteLabel={deleteLabel}
									onSelect={() => setSelectedId(r.id)}
									onToggleLock={() => toggleRegionLock(r.id)}
									onDelete={() => deleteRegion(r.id)}
								/>
							))}

						{!hasTargets && (
							<p className="text-xs text-muted-foreground px-2 py-1 italic">
								{isRegionModel
									? t("plugin.tracking.field.no_regions")
									: t("plugin.tracking.field.no_markers")}
							</p>
						)}
					</div>
				</SectionContent>
			</Section>

			{/* ── Tracking Settings ── */}
			<Section collapsible sectionKey={`${element.id}:tracking-settings`}>
				<SectionHeader>
					<SectionTitle>{t("plugin.tracking.section.tracking")}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<SectionFields>
						<TrackingSliderField
							element={element}
							trackId={trackId}
							paramKey="tracking.confidenceThreshold"
							label={t("plugin.tracking.field.confidence")}
							min={0}
							max={1}
							step={0.01}
							defaultValue={0.5}
						/>
					</SectionFields>
					{hasTargets && (
						<p className="text-xs text-muted-foreground px-2 pt-2 pb-1">
							{t("plugin.tracking.field.tracking_auto_hint")}
						</p>
					)}
				</SectionContent>
			</Section>

			{/* ── Apply ── */}
			<Section collapsible sectionKey={`${element.id}:tracking-apply`}>
				<SectionHeader>
					<SectionTitle>{t("plugin.tracking.section.apply")}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<SectionFields>
						<SectionField label={t("plugin.tracking.field.apply")}>
							<Select
								value={getString(element, "tracking.applyMode", "position")}
								onValueChange={(v) => updateParams({ "tracking.applyMode": v })}
							>
								<SelectTrigger className="w-full">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="position">
										{t("plugin.tracking.apply_mode.position")}
									</SelectItem>
									<SelectItem value="scale">
										{t("plugin.tracking.apply_mode.scale")}
									</SelectItem>
									<SelectItem value="rotation">
										{t("plugin.tracking.apply_mode.rotation")}
									</SelectItem>
									<SelectItem value="all">
										{t("plugin.tracking.apply_mode.all")}
									</SelectItem>
								</SelectContent>
							</Select>
						</SectionField>
					</SectionFields>
					<div className="flex gap-1 px-2 pt-2 pb-1">
						<button
							type="button"
							className="flex-1 px-2 py-1.5 text-xs rounded bg-accent hover:bg-accent/80 disabled:opacity-50"
							disabled={!hasTargets}
							onClick={() => {
								const applyMode = getString(
									element,
									"tracking.applyMode",
									"position",
								) as "position" | "scale" | "rotation" | "all";
								const result = editor.tracking.bakeToKeyframes({
									trackId,
									elementId: element.id,
									applyMode,
								});
								if (result.keyframesWritten === 0) {
									console.warn(
										"[tracking] bake: nothing written.",
										result.skipped,
									);
								} else {
									console.log(
										`[tracking] bake: ${result.keyframesWritten} keyframes written` +
											(result.skipped.length > 0
												? ` (skipped: ${result.skipped.join("; ")})`
												: ""),
									);
								}
							}}
						>
							{t("plugin.tracking.action.bake")}
						</button>
						<button
							type="button"
							className="px-2 py-1.5 text-xs rounded bg-accent hover:bg-accent/80 text-destructive disabled:opacity-50"
							disabled={!hasTargets}
							onClick={clearAll}
						>
							{t("plugin.tracking.action.clear_all")}
						</button>
					</div>
				</SectionContent>
			</Section>
		</div>
	);
}

export function buildTrackingTab(ctx: PropertyTabContext): PluginPropertyTab {
	const element = ctx.element;
	return {
		id: "tracking",
		label: "plugin.tracking.tab.label",
		icon: <ScanEyeIcon size={16} />,
		content: ({ trackId }) => (
			<TrackingTabContent element={element} trackId={trackId} />
		),
	};
}
