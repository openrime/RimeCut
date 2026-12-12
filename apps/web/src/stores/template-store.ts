import { create } from "zustand";
import type {
	TemplateCategory,
	TemplateParamValue,
	AspectRatio,
} from "@/lib/templates/types";

interface TemplateUIState {
	isOpen: boolean;
	activeCategory: TemplateCategory | "all";
	activeLevel: "template" | "clip" | "preset" | "all";
	activeSource: "builtin" | "user" | "remote" | "all";
	searchQuery: string;
	aspectRatioFilter: AspectRatio | "all";

	selectedTemplateId: string | null;
	previewParams: Record<string, TemplateParamValue>;

	openBrowser: () => void;
	closeBrowser: () => void;
	setCategory: (category: TemplateCategory | "all") => void;
	setLevel: (level: "template" | "clip" | "preset" | "all") => void;
	setSource: (source: "builtin" | "user" | "remote" | "all") => void;
	setSearch: (query: string) => void;
	setAspectRatioFilter: (ratio: AspectRatio | "all") => void;
	selectTemplate: (id: string | null) => void;
	setPreviewParam: (key: string, value: TemplateParamValue) => void;
	resetPreviewParams: () => void;
	setPreviewParams: (params: Record<string, TemplateParamValue>) => void;
}

export const useTemplateStore = create<TemplateUIState>()((set) => ({
	isOpen: false,
	activeCategory: "all",
	activeLevel: "all",
	activeSource: "all",
	searchQuery: "",
	aspectRatioFilter: "all",
	selectedTemplateId: null,
	previewParams: {},

	openBrowser: () => set({ isOpen: true }),
	closeBrowser: () =>
		set({
			isOpen: false,
			selectedTemplateId: null,
			previewParams: {},
		}),

	setCategory: (category) => set({ activeCategory: category }),
	setLevel: (level) => set({ activeLevel: level }),
	setSource: (source) => set({ activeSource: source }),
	setSearch: (query) => set({ searchQuery: query }),
	setAspectRatioFilter: (ratio) => set({ aspectRatioFilter: ratio }),

	selectTemplate: (id) =>
		set({
			selectedTemplateId: id,
			previewParams: {},
		}),

	setPreviewParam: (key, value) =>
		set((state) => ({
			previewParams: { ...state.previewParams, [key]: value },
		})),

	resetPreviewParams: () => set({ previewParams: {} }),

	setPreviewParams: (params) => set({ previewParams: params }),
}));
