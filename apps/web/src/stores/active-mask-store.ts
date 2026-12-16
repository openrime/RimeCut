import { create } from "zustand";

type ActiveMaskStore = {
	activeMaskByElement: Record<string, string>;
	setActiveMask: (args: {
		projectId: string;
		trackId: string;
		elementId: string;
		maskId: string;
	}) => void;
};

export function getMaskableElementKey({
	projectId,
	trackId,
	elementId,
}: {
	projectId: string;
	trackId: string;
	elementId: string;
}): string {
	return JSON.stringify([projectId, trackId, elementId]);
}

export function resolveActiveMaskId({
	maskIds,
	storedMaskId,
	selectedPointMaskId,
}: {
	maskIds: readonly string[];
	storedMaskId?: string | null;
	selectedPointMaskId?: string | null;
}): string | undefined {
	if (selectedPointMaskId && maskIds.includes(selectedPointMaskId))
		return selectedPointMaskId;
	if (storedMaskId && maskIds.includes(storedMaskId)) return storedMaskId;
	return maskIds[0];
}

export const useActiveMaskStore = create<ActiveMaskStore>((set) => ({
	activeMaskByElement: {},
	setActiveMask: ({ projectId, trackId, elementId, maskId }) => {
		const key = getMaskableElementKey({ projectId, trackId, elementId });
		set((state) => ({
			activeMaskByElement: { ...state.activeMaskByElement, [key]: maskId },
		}));
	},
}));
