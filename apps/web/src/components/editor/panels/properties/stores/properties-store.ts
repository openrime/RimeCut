import { create } from "zustand";

interface PropertiesState {
	activeTabPerType: Record<string, string>;
	tabActivationNonce: number;
	setActiveTab: (elementType: string, tabId: string) => void;
	isTransformScaleLocked: boolean;
	setTransformScaleLocked: (locked: boolean) => void;
	trackingTool: "point" | "region";
	setTrackingTool: (tool: "point" | "region") => void;
}

export const usePropertiesStore = create<PropertiesState>()((set) => ({
	activeTabPerType: {},
	tabActivationNonce: 0,
	setActiveTab: (elementType, tabId) =>
		set((state) => ({
			activeTabPerType: { ...state.activeTabPerType, [elementType]: tabId },
			tabActivationNonce: state.tabActivationNonce + 1,
		})),
	isTransformScaleLocked: false,
	setTransformScaleLocked: (locked) => set({ isTransformScaleLocked: locked }),
	trackingTool: "point",
	setTrackingTool: (tool) => set({ trackingTool: tool }),
}));
