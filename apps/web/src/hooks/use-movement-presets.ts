"use client";

import { useEffect, useState } from "react";
import type { MovementPreset } from "@rimecut/api";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";

export function getMovementPresets(): readonly MovementPreset[] {
	if (!injectionDispatcher.has("ui.movementPresets")) {
		return [];
	}
	const results = injectionDispatcher.dispatch("ui.movementPresets", undefined);
	return results.flat();
}

export function useMovementPresets(): readonly MovementPreset[] {
	const [presets, setPresets] = useState<readonly MovementPreset[]>(() =>
		getMovementPresets(),
	);

	useEffect(() => {
		const update = () => {
			setPresets(getMovementPresets());
		};
		update();
		return injectionDispatcher.subscribe(update);
	}, []);

	return presets;
}
