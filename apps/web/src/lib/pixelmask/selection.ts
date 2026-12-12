import { create } from "zustand";
import type { ElementBounds } from "@/lib/preview/element-bounds";

export type PixelMaskSelectionPrompt =
	| { kind: "box"; x0: number; y0: number; x1: number; y1: number }
	| { kind: "point"; x: number; y: number };

export interface PixelMaskSelectionSession {
	id: string;
	trackId: string;
	elementId: string;
	canvas: HTMLCanvasElement;
	time: number;
	revision: string;
	bounds: ElementBounds;
}

interface PixelMaskSelectionState {
	session: PixelMaskSelectionSession | null;
	prompt: PixelMaskSelectionPrompt | null;
	mode: "box" | "point";
	status: "selecting" | "generating" | "committing";
	error: string | null;
	start: (session: PixelMaskSelectionSession) => void;
	setPrompt: (prompt: PixelMaskSelectionPrompt | null) => void;
	setMode: (mode: "box" | "point") => void;
	setGenerating: () => void;
	setCommitting: () => void;
	finish: () => void;
	setError: (error: string) => void;
	cancel: () => void;
}

export const usePixelMaskSelection = create<PixelMaskSelectionState>((set) => ({
	session: null,
	prompt: null,
	mode: "box",
	status: "selecting",
	error: null,
	start: (session) =>
		set({
			session,
			prompt: null,
			mode: "box",
			status: "selecting",
			error: null,
		}),
	setPrompt: (prompt) => set({ prompt, error: null }),
	setMode: (mode) => set({ mode, prompt: null, error: null }),
	setGenerating: () => set({ status: "generating", error: null }),
	setCommitting: () => set({ status: "committing" }),
	finish: () =>
		set({ session: null, prompt: null, status: "selecting", error: null }),
	setError: (error) => set({ status: "selecting", error }),
	cancel: () =>
		set((state) =>
			state.status === "committing"
				? state
				: { session: null, prompt: null, status: "selecting", error: null },
		),
}));
