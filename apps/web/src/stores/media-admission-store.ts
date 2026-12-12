import { create } from "zustand";
import type { MediaRejectionNotice, MediaRejectionRepair } from "@rimecut/api";

export interface MediaRejectionItem extends MediaRejectionNotice {
	id: string;
	fileName: string;
	sourcePath?: string;
	isWebFile?: boolean;
	status: "transfer-required" | "invalid" | string;
	detectedVersion?: string;
	supportedVersion?: string;
	cause?: string;
	command?: string;
	commandExplanation?: string;
	commandExplanationKey?: string;
	i18nNamespace?: string;
	title?: string;
	description?: string;
	docsHelpButton?: string;
	conversionHelp?: string;
	repair?: MediaRejectionRepair;
}

export interface MediaAdmissionState {
	isOpen: boolean;
	rejections: MediaRejectionItem[];
	busyIds: Record<string, boolean>;
	errors: Record<string, string>;
	diagnostics: Record<string, string>;
	showRejections: (rejections: MediaRejectionItem[]) => void;
	removeRejection: (id: string) => void;
	setBusy: (options: { id: string; busy: boolean }) => void;
	setError: (options: { id: string; error?: string }) => void;
	setDiagnostics: (options: { id: string; diagnostics?: string }) => void;
	open: () => void;
	close: () => void;
	clear: () => void;
}

export const useMediaAdmissionStore = create<MediaAdmissionState>((set) => ({
	isOpen: false,
	rejections: [],
	busyIds: {},
	errors: {},
	diagnostics: {},
	showRejections: (newRejections) => {
		if (newRejections.length === 0) return;
		// ponytail: full batch replacement with reset maps
		const seen = new Set<string>();
		const unique = newRejections.filter((r) => {
			if (seen.has(r.id)) return false;
			seen.add(r.id);
			return true;
		});
		set({
			isOpen: true,
			rejections: unique,
			busyIds: {},
			errors: {},
			diagnostics: {},
		});
	},
	removeRejection: (id) =>
		set((state) => {
			// ponytail: ignore updates for absent IDs
			if (!state.rejections.some((r) => r.id === id)) return state;
			const remaining = state.rejections.filter((r) => r.id !== id);
			const { [id]: _, ...nextBusy } = state.busyIds;
			const { [id]: __, ...nextErrors } = state.errors;
			const { [id]: ___, ...nextDiagnostics } = state.diagnostics;
			return {
				rejections: remaining,
				isOpen: remaining.length > 0 ? state.isOpen : false,
				busyIds: nextBusy,
				errors: nextErrors,
				diagnostics: nextDiagnostics,
			};
		}),
	setBusy: ({ id, busy }) =>
		set((state) => {
			if (!state.rejections.some((r) => r.id === id)) return state;
			return {
				busyIds: { ...state.busyIds, [id]: busy },
			};
		}),
	setError: ({ id, error }) =>
		set((state) => {
			if (!state.rejections.some((r) => r.id === id)) return state;
			if (error === undefined) {
				const { [id]: _, ...nextErrors } = state.errors;
				return { errors: nextErrors };
			}
			return { errors: { ...state.errors, [id]: error } };
		}),
	setDiagnostics: ({ id, diagnostics }) =>
		set((state) => {
			if (!state.rejections.some((r) => r.id === id)) return state;
			if (diagnostics === undefined) {
				const { [id]: _, ...nextDiagnostics } = state.diagnostics;
				return { diagnostics: nextDiagnostics };
			}
			return { diagnostics: { ...state.diagnostics, [id]: diagnostics } };
		}),
	open: () =>
		set((state) => ({
			isOpen: state.rejections.length > 0,
		})),
	close: () =>
		// ponytail: dismiss and clear batch without cancelling in-flight repairs
		set({
			isOpen: false,
			rejections: [],
			busyIds: {},
			errors: {},
			diagnostics: {},
		}),
	clear: () =>
		set({
			isOpen: false,
			rejections: [],
			busyIds: {},
			errors: {},
			diagnostics: {},
		}),
}));
