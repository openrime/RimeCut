import { useEffect, useState } from "react";

const DESKTOP_BREAKPOINT = 1024;

export type LayoutMode = "desktop" | "mobile";

export function useLayoutMode(): LayoutMode {
	const [mode, setMode] = useState<LayoutMode>("desktop");

	useEffect(() => {
		const mql = window.matchMedia(`(max-width: ${DESKTOP_BREAKPOINT - 1}px)`);
		const onChange = () => {
			setMode(mql.matches ? "mobile" : "desktop");
		};
		onChange();
		mql.addEventListener("change", onChange);
		return () => mql.removeEventListener("change", onChange);
	}, []);

	return mode;
}
