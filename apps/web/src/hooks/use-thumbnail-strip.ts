"use client";

import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	type RefObject,
} from "react";
import type { MediaAsset } from "@/lib/media/types";
import {
	thumbnailSourceKey,
	thumbnailStripCache,
} from "@/services/thumbnail-cache/service";
import type { ThumbnailStrip } from "@/services/thumbnail-cache/types";

export function useThumbnailVisibility(
	visibilityRef: RefObject<HTMLElement | null>,
): boolean {
	const [visible, setVisible] = useState(false);
	const observation = useRef<{
		element: HTMLElement;
		observer: IntersectionObserver;
	} | null>(null);

	useEffect(() => {
		const element = visibilityRef.current;
		if (observation.current?.element === element) return;
		observation.current?.observer.disconnect();
		observation.current = null;
		setVisible(false);
		if (!element) return;
		const observer = new IntersectionObserver(
			(entries) =>
				setVisible(
					entries.some(
						(entry) =>
							entry.isIntersecting &&
							entry.intersectionRect.width > 0 &&
							entry.intersectionRect.height > 0,
					),
				),
			{ threshold: 0 },
		);
		observer.observe(element);
		observation.current = { element, observer };
	});
	useEffect(
		() => () => {
			observation.current?.observer.disconnect();
			observation.current = null;
		},
		[],
	);
	return visible;
}

/** Visible consumers share one source build; hidden clips never start even its plan. */
export function useThumbnailStrip({
	asset,
	visible,
}: {
	asset: MediaAsset | null;
	visible: boolean;
}): ThumbnailStrip | null {
	const mediaId = asset?.type === "video" ? asset.id : null;
	const sourceKey = useMemo(
		() => (asset && mediaId ? thumbnailSourceKey({ asset }) : null),
		[asset, mediaId],
	);
	const waitingForPanoramaTelemetry =
		asset?.panoramic?.needsStitching === true &&
		asset.telemetryStatus === "pending";
	const assetRef = useRef(asset);
	assetRef.current = asset;

	const subscribe = useCallback(
		(listener: () => void) =>
			mediaId
				? thumbnailStripCache.subscribeMediaId({ mediaId, listener })
				: () => {},
		[mediaId],
	);
	const getSnapshot = useCallback(
		() =>
			mediaId && sourceKey
				? thumbnailStripCache.peek({ mediaId, sourceKey })
				: null,
		[mediaId, sourceKey],
	);
	const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => null);

	useEffect(() => {
		const currentAsset = assetRef.current;
		if (
			!visible ||
			waitingForPanoramaTelemetry ||
			!mediaId ||
			!sourceKey ||
			!currentAsset
		)
			return;
		return thumbnailStripCache.retain({ asset: currentAsset, sourceKey });
	}, [visible, waitingForPanoramaTelemetry, mediaId, sourceKey]);

	return snapshot;
}
