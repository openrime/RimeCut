import { useEffect, useState } from "react";

export type Orientation = "portrait" | "landscape";

export function useOrientation(): Orientation {
	const [orientation, setOrientation] = useState<Orientation>("portrait");

	useEffect(() => {
		const mql = window.matchMedia("(orientation: portrait)");
		const onChange = () => {
			setOrientation(mql.matches ? "portrait" : "landscape");
		};
		onChange();
		mql.addEventListener("change", onChange);
		return () => mql.removeEventListener("change", onChange);
	}, []);

	return orientation;
}
