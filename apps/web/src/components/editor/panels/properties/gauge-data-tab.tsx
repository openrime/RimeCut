import type { TimelineEditElementAction } from "@rimecut/api/headless";
import { useEffect, useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import { DashboardSpeed02Icon } from "@hugeicons/core-free-icons";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import { GAUGE_CATALOG } from "@/lib/gauge/gauge-catalog";
import { loadGaugeChannelsForAsset } from "@/lib/gauge/data-service";
import type { GaugeElement } from "@/lib/timeline";
import {
	findCoveringAnchorVideo,
	findExplicitAnchorVideo,
} from "@/lib/gauge/anchor-resolution";
import {
	LegacyGlobeNotice,
	MotionAttitudeEditor,
} from "./components/motion-attitude-editor";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { cn } from "@/utils/ui";
import type { PropertiesTabDef, TabContentProps } from "./registry";
import type { EditorCore } from "@/core";

const A_CHANNELS = [
	"speed",
	"altitude",
	"gradient",
	"temperature",
	"heading",
	"datetime",
	"gps-fix",
] as const;
const B_CHANNELS = ["view-pan", "view-tilt", "view-roll", "view-fov"] as const;
export type GaugeChannelOption = {
	value: string;
	group: "a" | "b";
	disabled: boolean;
	selected: boolean;
};

export function buildGaugeChannelOptions({
	availableChannels,
	defaultBindings,
}: {
	availableChannels: readonly string[];
	defaultBindings: Record<string, string>;
}): GaugeChannelOption[] {
	return [
		...A_CHANNELS.map((value) => ({
			value,
			group: "a" as const,
			disabled: !availableChannels.includes(value),
			selected: Object.values(defaultBindings).includes(value),
		})),
		...B_CHANNELS.map((value) => ({
			value,
			group: "b" as const,
			disabled: false,
			selected: Object.values(defaultBindings).includes(value),
		})),
	];
}

export function buildGaugeDataTab({
	element,
}: {
	element: GaugeElement;
}): PropertiesTabDef {
	const relative = element.gaugeId === "motion-relative";
	const isMotion = element.gaugeId === "motion-attitude" || relative;
	const isLegacyGlobe = element.gaugeId === "panorama-globe";
	return {
		id: "data",
		label: isMotion
			? "editor.panels.properties.tab.motion"
			: "editor.panels.properties.tab.data",
		icon: <HugeiconsIcon icon={DashboardSpeed02Icon} />,
		content: ({ trackId }: TabContentProps) =>
			isLegacyGlobe ? (
				<LegacyGlobeNotice
					key={element.id}
					element={element}
					trackId={trackId}
				/>
			) : isMotion ? (
				<MotionAttitudeEditor
					key={element.id}
					element={element}
					trackId={trackId}
					relative={relative}
				/>
			) : (
				<GaugeDataTab element={element} trackId={trackId} />
			),
	};
}

function GaugeDataTab({
	element,
	trackId,
}: {
	element: GaugeElement;
	trackId: string;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const definition = GAUGE_CATALOG[element.gaugeId];
	const [availableChannels, setAvailableChannels] = useState<string[] | null>(
		null,
	);
	useEffect(() => {
		let cancelled = false;
		const assetId =
			element.mediaId ?? resolveAnchorMediaId({ editor, element });
		if (!assetId) {
			setAvailableChannels([]);
			return;
		}
		loadGaugeChannelsForAsset({ assetId })
			.then((channels) => {
				if (!cancelled) {
					setAvailableChannels(
						channels
							// A channel is selectable only if it actually holds
							// finite samples — a `times`-only or all-NaN channel
							// would render "--" while advertising data.
							.filter((c) => c.values?.some((v) => Number.isFinite(v)) === true)
							.map((c) => c.id),
					);
				}
			})
			.catch(() => {
				if (!cancelled) setAvailableChannels([]);
			});
		return () => {
			cancelled = true;
		};
	}, [editor, element]);
	if (!definition) return null;
	const options = buildGaugeChannelOptions({
		availableChannels: availableChannels ?? [],
		defaultBindings: definition.defaultBindings,
	});
	const commit = (intent: TimelineEditElementAction) => {
		void editor.timeline
			.editElement({ trackId, elementId: element.id, intent })
			.catch((error) => console.error("Timeline mutation failed:", error));
	};
	const missingSensorData =
		availableChannels !== null &&
		definition.inputs.some((slot) => {
			const channel =
				element.bindings[slot.id] ?? definition.defaultBindings[slot.id];
			return (
				channel !== undefined &&
				!channel.startsWith("view-") &&
				!availableChannels.includes(channel)
			);
		});
	return (
		<div className="space-y-3 p-3">
			{missingSensorData && (
				<div
					data-testid="gauge-source-data-missing"
					className="rounded border border-border bg-muted/40 px-2 py-1.5 text-[11px] text-muted-foreground"
				>
					{t("gauge.noSensorData" as never)}
				</div>
			)}
			{definition.inputs.map((slot) => {
				const value =
					element.bindings[slot.id] ??
					definition.defaultBindings[slot.id] ??
					"";
				return (
					<div className="space-y-1" key={slot.id}>
						<span className="text-xs">{t(slot.labelKey as never)}</span>
						<Select
							value={value}
							onValueChange={(next) =>
								commit({
									action: "set-gauge-binding",
									slot: slot.id,
									value: next,
								})
							}
						>
							<SelectTrigger className="h-7 text-xs">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<div className="px-2 py-1 text-[10px] text-muted-foreground">
									{t("gauge.group.sensor" as never)}
								</div>
								{options
									.filter((o) => o.group === "a")
									.map((o) => (
										<SelectItem
											key={o.value}
											value={o.value}
											disabled={o.disabled}
										>
											{t(`gauge.channel.${o.value}` as never)}
											{o.disabled
												? ` (${t("gauge.unavailable" as never)})`
												: ""}
										</SelectItem>
									))}
								<div className="px-2 py-1 text-[10px] text-muted-foreground">
									{t("gauge.group.view" as never)}
								</div>
								{options
									.filter((o) => o.group === "b")
									.map((o) => (
										<SelectItem key={o.value} value={o.value}>
											{t(`gauge.channel.${o.value}` as never)}
										</SelectItem>
									))}
							</SelectContent>
						</Select>
					</div>
				);
			})}
			<div className="space-y-1">
				<span className="text-xs">{t("gauge.unitSystem" as never)}</span>
				<div className="flex gap-1">
					{(["metric", "imperial"] as const).map((unit) => (
						<button
							type="button"
							className={cn(
								"rounded px-2 py-1 text-xs",
								element.unitSystem === unit
									? "bg-accent"
									: "text-muted-foreground",
							)}
							key={unit}
							onClick={() =>
								commit({ action: "set-gauge-unit-system", unitSystem: unit })
							}
						>
							{t(`properties.gauge.unit_${unit}`)}
						</button>
					))}
				</div>
			</div>
		</div>
	);
}
export function resolveAnchorMediaId({
	editor,
	element,
}: {
	editor: EditorCore;
	element: GaugeElement;
}): string | undefined {
	const tracks = editor.scenes.getActiveSceneOrNull()?.tracks;
	if (!tracks) return undefined;
	// Same shared resolver the renderer uses — availability can never
	// disagree with what the compositor actually samples.
	// Motion attitude and retired globes never silently bind another video on restore.
	if (
		element.gaugeId === "motion-attitude" ||
		element.gaugeId === "motion-relative" ||
		element.gaugeId === "panorama-globe"
	) {
		if (!element.sourceElementId) return undefined;
		const anchor = findExplicitAnchorVideo({
			tracks: [tracks.main, ...tracks.overlay],
			sourceElementId: element.sourceElementId,
		});
		return anchor?.mediaId;
	}
	const anchor = element.sourceElementId
		? findExplicitAnchorVideo({
				tracks: [tracks.main, ...tracks.overlay],
				sourceElementId: element.sourceElementId,
			})
		: findCoveringAnchorVideo({
				tracks: [tracks.main, ...tracks.overlay],
				startTime: Number(element.startTime),
			});
	return anchor?.mediaId;
}
