"use client";

import { useContext } from "react";
import { PluginHostContext } from "@rimecut/api";

function PanoramaIcon({ size = 12 }: { size?: number }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={2}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M2 6c2 0 4.5 1.5 10 1.5S20 6 22 6v12c-2 0-4.5-1.5-10-1.5S4 18 2 18V6Z" />
			<path d="M12 7.5v9" />
			<path d="M7 7.2v9.6" />
			<path d="M17 7.2v9.6" />
		</svg>
	);
}

export function PanoramicBadge({
	needsStitching,
}: {
	needsStitching?: boolean;
}) {
	const host = useContext(PluginHostContext);
	const label = host
		? host.t(
				needsStitching
					? "plugin.panorama.badge.raw"
					: "plugin.panorama.badge.panoramic",
			)
		: "360°";
	return (
		<span role="img" title={label} aria-label={label}>
			<PanoramaIcon size={12} />
		</span>
	);
}
