"use client";

import Image from "next/image";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { DraggableItem } from "@/components/editor/panels/assets/draggable-item";
import { Spinner } from "@/components/ui/spinner";
import { useEditor } from "@/hooks/use-editor";
import { useElementSelection } from "@/hooks/timeline/element/use-element-selection";
import { useT } from "@/lib/i18n";
import { GAUGE_CATALOG, type GaugeDefinition } from "@/lib/gauge/gauge-catalog";
import { buildGaugeElement } from "@/lib/timeline/element-utils";
import type { TimelineDragData } from "@/lib/timeline/drag";
import { cn } from "@/utils/ui";

export function getGaugeCatalogItems(): GaugeDefinition[] {
	return Object.values(GAUGE_CATALOG);
}

export function buildGaugeDragPayload({
	gaugeId,
	name,
	labelKey,
	sourceElementId,
	mediaId,
}: {
	gaugeId: string;
	name: string;
	labelKey: string;
	sourceElementId?: string;
	mediaId?: string;
}): TimelineDragData {
	return {
		id: gaugeId,
		type: "gauge",
		gaugeId,
		name,
		labelKey,
		sourceElementId,
		mediaId,
	};
}

type SourceElement = { id: string; type: string; mediaId?: string };
export function resolveGaugeSource({
	selectedElements,
}: {
	selectedElements: readonly SourceElement[];
}): { sourceElementId?: string; mediaId?: string } {
	if (selectedElements.length !== 1 || selectedElements[0]?.type !== "video")
		return {};
	const element = selectedElements[0];
	return element.mediaId
		? { sourceElementId: element.id, mediaId: element.mediaId }
		: {};
}

export function GaugesView() {
	const t = useT("editor.panels");
	const editor = useEditor();
	const { selectedElements } = useElementSelection();
	const selectedResolved = useMemo(
		() =>
			editor.timeline
				.getElementsWithTracks({ elements: selectedElements })
				.map(({ element }) => element as SourceElement),
		[editor, selectedElements],
	);
	const source = useMemo(
		() => resolveGaugeSource({ selectedElements: selectedResolved }),
		[selectedResolved],
	);

	return (
		<div className="flex flex-col gap-3 pb-4">
			<p className="rounded-md bg-muted/40 p-2 text-xs text-muted-foreground">
				{t("gauge.requirementsHint" as never)}
			</p>
			<div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
				{getGaugeCatalogItems().map((gauge) => (
					<GaugeItem key={gauge.id} gauge={gauge} source={source} />
				))}
			</div>
		</div>
	);
}

function GaugeItem({
	gauge,
	source,
}: {
	gauge: GaugeDefinition;
	source: { sourceElementId?: string; mediaId?: string };
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const [isAdding, setIsAdding] = useState(false);
	const displayName = t(gauge.labelKey as never);
	const handleAdd = async () => {
		setIsAdding(true);
		try {
			// Element names persist the catalog labelKey; every surface
			// translates at render so saved projects follow the UI locale.
			const element = buildGaugeElement({
				gaugeId: gauge.id,
				name: gauge.labelKey,
				startTime: editor.playback.getCurrentTime(),
				...source,
			});
			await editor.timeline.insertElement({
				placement: { mode: "auto" },
				element,
			});
		} catch (error) {
			console.error("Failed to add gauge:", error);
			toast.error(t("gauge.addToTimelineFailed" as never));
		} finally {
			setIsAdding(false);
		}
	};
	return (
		<div
			data-testid={`gauge-card-${gauge.id}`}
			className={cn("relative", isAdding && "pointer-events-none opacity-50")}
		>
			<DraggableItem
				name={displayName}
				preview={
					<div className="flex size-full items-center justify-center p-2">
						<Image
							src={gauge.thumb}
							alt={displayName}
							width={120}
							height={80}
							className="size-full object-contain"
						/>
					</div>
				}
				dragData={buildGaugeDragPayload({
					gaugeId: gauge.id,
					name: displayName,
					labelKey: gauge.labelKey,
					sourceElementId: source.sourceElementId,
					mediaId: source.mediaId,
				})}
				onAddToTimeline={handleAdd}
				aspectRatio={gauge.size.width / gauge.size.height}
				shouldShowLabel
				isRounded
				variant="card"
				containerClassName="w-full"
			/>
			{isAdding && (
				<div className="absolute inset-0 z-10 flex items-center justify-center rounded-md bg-black/60">
					<Spinner className="size-6 text-white" />
				</div>
			)}
		</div>
	);
}
