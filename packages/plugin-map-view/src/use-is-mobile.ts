import { useEffect, useState } from "react";

/**
 * Match the host's `useLayoutMode` breakpoint so the plugin's mobile-skip
 * threshold aligns with the properties-panel layout it's rendered inside.
 * Duplicated here (small, well-defined) rather than importing from host
 * source — plugins live outside the app boundary.
 */
const DESKTOP_BREAKPOINT_PX = 1024;

/**
 * Returns true when viewport width is below the desktop breakpoint. SSR
 * and pre-hydration render deterministically as `false` (desktop) so the
 * first client paint matches server output.
 */
export function useIsMobile(): boolean {
	const [isMobile, setIsMobile] = useState<boolean>(false);

	useEffect(() => {
		const mql = window.matchMedia(
			`(max-width: ${DESKTOP_BREAKPOINT_PX - 1}px)`,
		);
		const onChange = () => setIsMobile(mql.matches);
		onChange();
		mql.addEventListener("change", onChange);
		return () => mql.removeEventListener("change", onChange);
	}, []);

	return isMobile;
}
