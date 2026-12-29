import { create } from "zustand";
import type { VideoProviderId } from "@/lib/genai/video/types";

/** In-memory ledger for GenAI image and provider-qualified video tasks. */
export type GenaiTaskKind = "video" | "image";
export type GenaiTaskStatus =
	| "queued"
	| "running"
	| "succeeded"
	| "failed"
	| "cancelled";

interface GenaiTaskBase {
	id: string;
	kind: GenaiTaskKind;
	status: GenaiTaskStatus;
	prompt: string;
	createdAt: number;
	updatedAt: number;
	progressPercent?: number;
	errorMessage?: string;
}

export interface GenaiVideoTask extends GenaiTaskBase {
	kind: "video";
	provider: VideoProviderId;
	providerTaskId?: string;
	model: string;
	aspectRatio: string;
	resolution: string;
	durationSeconds: number;
	/** Preserve the requested local edit when the remote generation is retried. */
	insertToTimeline?: boolean;
	startTimeSeconds?: number;
	references?: Array<{
		mediaAssetId: string;
		role: "first_frame" | "last_frame" | "reference";
	}>;
	/** Set after the succeeded response is materialized into a MediaAsset. */
	mediaAssetId?: string;
}

export interface GenaiImageTaskEntry extends GenaiTaskBase {
	kind: "image";
	model: string;
	aspectRatio: string;
	/** Populated as each variant lands. */
	mediaAssetIds?: string[];
}

export type GenaiTask = GenaiVideoTask | GenaiImageTaskEntry;

interface GenaiTasksStore {
	tasks: GenaiTask[];
	add: (task: GenaiTask) => void;
	patch: (id: string, patch: Partial<GenaiTask>) => void;
	remove: (id: string) => void;
	clearFinished: () => void;
}

export const useGenaiTasksStore = create<GenaiTasksStore>()((set) => ({
	tasks: [],
	add: (task) => set((s) => ({ tasks: [task, ...s.tasks] })),
	patch: (id, patch) =>
		set((s) => ({
			tasks: s.tasks.map((t) =>
				t.id === id
					? ({ ...t, ...patch, updatedAt: Date.now() } as GenaiTask)
					: t,
			),
		})),
	remove: (id) => set((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) })),
	clearFinished: () =>
		set((s) => ({
			tasks: s.tasks.filter(
				(t) => t.status === "queued" || t.status === "running",
			),
		})),
}));
