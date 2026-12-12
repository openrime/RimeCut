import { create } from "zustand";

interface MovementStore {
	selectedMovementId: string | null;
	selectedElementRef: { trackId: string; elementId: string } | null;
	selectMovement: (
		ref: { trackId: string; elementId: string } | null,
		movementId: string | null,
	) => void;
	clearSelection: () => void;
}

export const useMovementStore = create<MovementStore>((set) => ({
	selectedMovementId: null,
	selectedElementRef: null,
	selectMovement: (ref, movementId) =>
		set({ selectedElementRef: ref, selectedMovementId: movementId }),
	clearSelection: () =>
		set({ selectedMovementId: null, selectedElementRef: null }),
}));
