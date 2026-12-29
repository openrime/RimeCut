import { create } from "zustand";

export interface GenaiReferenceSlot {
	id: string;
	mediaAssetId: string;
	role: "first_frame" | "last_frame";
	name: string;
	thumbnailUrl?: string;
}

export const EMPTY_GENAI_REFERENCES: GenaiReferenceSlot[] = [];

interface GenaiReferencesState {
	byProject: Record<string, GenaiReferenceSlot[]>;
	setReferences: (
		projectId: string,
		update:
			| GenaiReferenceSlot[]
			| ((prior: GenaiReferenceSlot[]) => GenaiReferenceSlot[]),
	) => void;
}

/** Shared panel/Agent draft state. Slot edits neither upload bytes nor author timeline history. */
export const useGenaiReferencesStore = create<GenaiReferencesState>()(
	(set) => ({
		byProject: {},
		setReferences(projectId, update) {
			if (!projectId)
				throw new Error("An active project is required for references.");
			set((state) => {
				const prior = state.byProject[projectId] ?? EMPTY_GENAI_REFERENCES;
				const next = typeof update === "function" ? update(prior) : update;
				if (next.length > 12)
					throw new Error("At most 12 reference slots are allowed.");
				if (new Set(next.map((slot) => slot.id)).size !== next.length)
					throw new Error("Reference slot IDs must be unique.");
				return { byProject: { ...state.byProject, [projectId]: next } };
			});
		},
	}),
);
