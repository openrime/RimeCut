import { useMemo, useSyncExternalStore } from "react";
import { useT } from "@/lib/i18n";
import type { ClipStatusSource } from "@rimecut/api";
import type { VideoElement } from "@/lib/timeline";
import type { MediaAsset } from "@/lib/media/types";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { getPropertySourceTime } from "@/lib/plugins/property-source-time";
import { getClipTimeAtSourceTime } from "@/lib/retime";
import { layoutClipStatus } from "./clip-status-layout";

const colors = {
	running: "#3b9cff",
	ready: "#36d68b",
	unsupported: "#e5a335",
	failed: "#ff525b",
};
function Band({
	source,
	element,
}: {
	source: ClipStatusSource;
	element: VideoElement;
}) {
	const t = useT("editor");
	const snapshot = useSyncExternalStore(
		source.subscribe,
		source.getSnapshot,
		source.getSnapshot,
	);
	const spans = useMemo(
		() =>
			layoutClipStatus(snapshot, element.duration, (ticks) =>
				getClipTimeAtSourceTime({
					sourceTime: Math.max(0, ticks - element.trimStart),
					sourceStart: element.trimStart,
					retime: element.retime,
				}),
			),
		[element, snapshot],
	);
	return (
		<div
			className="relative h-1 overflow-hidden rounded-full bg-zinc-500"
			data-testid="clip-status-band"
		>
			{spans.map(({ left, width, state }) => {
				const alert = state === "unsupported" || state === "failed";
				return (
					<span
						key={left}
						data-state={state}
						title={t(`export.band_${state}` as const)}
						className="pointer-events-auto absolute inset-y-0"
						style={{
							left: alert ? `min(${left}%, calc(100% - 2px))` : `${left}%`,
							width: `${width}%`,
							minWidth: alert ? 2 : 1,
							zIndex: alert ? 1 : 0,
							backgroundColor: colors[state],
						}}
					/>
				);
			})}
		</div>
	);
}
export function ClipStatusBands({
	element,
	mediaAsset,
	selected,
}: {
	element: VideoElement;
	mediaAsset?: MediaAsset;
	selected: boolean;
}) {
	const sources = useMemo(
		() =>
			injectionDispatcher
				.dispatch("timeline.clipStatusRanges", {
					elementType: "video",
					element,
					mediaAsset: mediaAsset as Record<string, unknown> | undefined,
					selected,
					sourceTimeAtTimeline: (t) => getPropertySourceTime(element, t),
				})
				.filter((s): s is ClipStatusSource => !!s),
		[element, mediaAsset, selected],
	);
	if (!sources.length) return null;
	return (
		<div
			aria-hidden="true"
			className="pointer-events-none absolute inset-x-0.5 top-0.5 z-10 grid gap-px overflow-hidden"
		>
			{sources.map((source) => (
				<Band key={source.id} source={source} element={element} />
			))}
		</div>
	);
}
