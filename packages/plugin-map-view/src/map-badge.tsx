"use client";

import type { ReactNode } from "react";
import { MapPinIcon } from "lucide-react";
import type { GpsMetadata } from "./types";

/**
 * Small pin icon shown on the media library thumbnail when this asset has
 * a GPS track. Matches the visual weight of other plugin badges
 * (12 px, currentColor).
 *
 * Returns null when the asset has no GPS metadata so the host's badge
 * aggregator can compose plugin badges without conditional wrapping.
 */
export function getMapBadge(asset: Record<string, unknown>): ReactNode | null {
	const gps = asset.gps as GpsMetadata | undefined;
	if (!gps?.hasGps) return null;
	return <MapPinIcon size={12} />;
}
