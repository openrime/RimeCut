/**
 * Session edit history: bounded undo/redo stack over applied edit
 * commands (Task 2.1 of the timeline edit command protocol plan).
 *
 * Entries carry the undoToken plus before/after scene payloads and only the
 * touched project settings. Groups/gestures retain each setting's earliest
 * before value even when that setting first appears in a later edit;
 * undo/redo RE-APPLY the opposite payload through the normal edit
 * pipeline (a new revision each time — revision stays monotonic, no
 * time travel). Gesture coalescing: consecutive applied entries that
 * share a `mergeKey` collapse into one entry whose before-state is
 * the gesture's first. Groups: `beginEditGroup(label)` collects
 * subsequent entries until `endEditGroup()` and undoes as one unit.
 *
 * Pure data structure — the session owns when to push.
 */
import type { ProjectRevision } from "./project-document";
import type { TimelineProjectSettings } from "./edit-executors";
import type { DocumentDelta } from "./project-transaction";

/** A native-generated document delta; it intentionally carries no scene ID. */
export interface DocumentHistoryEntry {
	readonly undoToken: string;
	readonly commandIds: readonly string[];
	readonly delta: DocumentDelta;
}

export type SessionHistoryEntry =
	| { readonly scope: "scene"; readonly entry: EditHistoryEntry }
	| { readonly scope: "document"; readonly entry: DocumentHistoryEntry };

/** One undoable unit of applied edit history. */
export interface EditHistoryEntry {
	readonly undoToken: string;
	readonly commandIds: readonly string[];
	readonly sceneId: string;
	/** Scene payload before the entry's first edit. */
	readonly before: Record<string, unknown>;
	/** Scene payload after the entry's last edit. */
	readonly after: Record<string, unknown>;
	/** Complete stored document payloads, including portable scene wrappers. */
	readonly relatedBefore?: Readonly<Record<string, Record<string, unknown>>>;
	readonly relatedAfter?: Readonly<Record<string, Record<string, unknown>>>;
	/** Snapshots contain only settings whose values changed. */
	readonly beforeSettings?: TimelineProjectSettings;
	readonly afterSettings?: TimelineProjectSettings;
	readonly mergeKey?: string;
	readonly groupLabel?: string;
}

export interface EditHistoryOptions {
	/** Max undo entries (default 200, matching the UI's prior limit). */
	readonly limit?: number;
}

export class EditHistory {
	private undoStack: SessionHistoryEntry[] = [];
	private redoStack: SessionHistoryEntry[] = [];
	private readonly limit: number;
	private openGroup: { label: string; entry: EditHistoryEntry | null } | null =
		null;

	constructor(options: EditHistoryOptions = {}) {
		this.limit = options.limit ?? 200;
	}

	/**
	 * Record one applied edit. Merges into the top entry when the
	 * mergeKey matches (gesture coalescing) or an open group absorbs
	 * it; otherwise pushes a fresh entry.
	 */
	push(entry: EditHistoryEntry): void {
		this.redoStack = [];
		const scoped: SessionHistoryEntry = { scope: "scene", entry };
		if (this.openGroup) {
			const group = this.openGroup.entry;
			const merged = group
				? {
						...group,
						after: entry.after,
						relatedBefore: { ...entry.relatedBefore, ...group.relatedBefore },
						relatedAfter: { ...group.relatedAfter, ...entry.relatedAfter },
						beforeSettings: {
							...entry.beforeSettings,
							...group.beforeSettings,
						},
						afterSettings: { ...group.afterSettings, ...entry.afterSettings },
						commandIds: [...group.commandIds, ...entry.commandIds],
					}
				: { ...entry, groupLabel: this.openGroup.label };
			if (group)
				this.undoStack[this.undoStack.length - 1] = {
					scope: "scene",
					entry: merged,
				};
			else this.undoStack.push({ scope: "scene", entry: merged });
			this.openGroup.entry = merged;
		} else {
			const top = this.undoStack[this.undoStack.length - 1];
			if (
				top?.scope === "scene" &&
				!top.entry.groupLabel &&
				top.entry.sceneId === entry.sceneId &&
				entry.mergeKey !== undefined &&
				top.entry.mergeKey === entry.mergeKey
			) {
				this.undoStack[this.undoStack.length - 1] = {
					scope: "scene",
					entry: {
						...top.entry,
						after: entry.after,
						relatedBefore: {
							...entry.relatedBefore,
							...top.entry.relatedBefore,
						},
						relatedAfter: { ...top.entry.relatedAfter, ...entry.relatedAfter },
						beforeSettings: {
							...entry.beforeSettings,
							...top.entry.beforeSettings,
						},
						afterSettings: {
							...top.entry.afterSettings,
							...entry.afterSettings,
						},
						commandIds: [...top.entry.commandIds, ...entry.commandIds],
					},
				};
			} else this.undoStack.push(scoped);
		}
		while (this.undoStack.length > this.limit) this.undoStack.shift();
	}

	/** Record a document transaction outside any scene group. */
	pushDocument(entry: DocumentHistoryEntry): boolean {
		if (this.openGroup) return false;
		this.redoStack = [];
		this.undoStack.push({ scope: "document", entry });
		while (this.undoStack.length > this.limit) this.undoStack.shift();
		return true;
	}

	canRecordDocument(): boolean {
		return this.openGroup === null;
	}

	/** The session checks a group target before executing any mutation. */
	canRecord(sceneId: string): boolean {
		return !this.openGroup?.entry || this.openGroup.entry.sceneId === sceneId;
	}

	peekUndo(): EditHistoryEntry | null {
		const top = this.undoStack[this.undoStack.length - 1];
		return top?.scope === "scene" ? top.entry : null;
	}

	peekRedo(): EditHistoryEntry | null {
		const top = this.redoStack[this.redoStack.length - 1];
		return top?.scope === "scene" ? top.entry : null;
	}

	peekSessionUndo(): SessionHistoryEntry | null {
		return this.undoStack[this.undoStack.length - 1] ?? null;
	}

	peekSessionRedo(): SessionHistoryEntry | null {
		return this.redoStack[this.redoStack.length - 1] ?? null;
	}

	/** Legacy scene removal prunes scene entries, never document entries. */
	retainScenes(sceneIds: ReadonlySet<string>): void {
		const referencesSurvive = (entry: SessionHistoryEntry) =>
			entry.scope === "document" ||
			(sceneIds.has(entry.entry.sceneId) &&
				[
					...Object.keys(entry.entry.relatedBefore ?? {}),
					...Object.keys(entry.entry.relatedAfter ?? {}),
				].every((sceneId) => sceneIds.has(sceneId)));
		this.undoStack = this.undoStack.filter(referencesSurvive);
		this.redoStack = this.redoStack.filter(referencesSurvive);
		if (
			this.openGroup?.entry &&
			!referencesSurvive({ scope: "scene", entry: this.openGroup.entry })
		) {
			this.openGroup = null;
		}
	}

	/** An applied, unrecorded edit still forks the redo branch. */
	clearRedo(): void {
		this.redoStack = [];
	}

	/** Terminate gesture coalescing without changing the historical payload. */
	terminateMerge(): void {
		const top = this.undoStack[this.undoStack.length - 1];
		if (top?.scope !== "scene") return;
		this.undoStack[this.undoStack.length - 1] = {
			scope: "scene",
			entry: { ...top.entry, mergeKey: undefined },
		};
	}

	/** Pop a scene entry only; document entries remain authoritative for project history. */
	popUndo(): EditHistoryEntry | null {
		this.finaliseGroup();
		const scoped = this.undoStack[this.undoStack.length - 1];
		if (!scoped || scoped.scope !== "scene") return null;
		this.undoStack.pop();
		this.redoStack.push(scoped);
		return scoped.entry;
	}

	popRedo(): EditHistoryEntry | null {
		const scoped = this.redoStack[this.redoStack.length - 1];
		if (!scoped || scoped.scope !== "scene") return null;
		this.redoStack.pop();
		this.undoStack.push(scoped);
		return scoped.entry;
	}

	popSessionUndo(): SessionHistoryEntry | null {
		this.finaliseGroup();
		const entry = this.undoStack.pop() ?? null;
		if (entry) this.redoStack.push(entry);
		return entry;
	}

	popSessionRedo(): SessionHistoryEntry | null {
		const entry = this.redoStack.pop() ?? null;
		if (entry) this.undoStack.push(entry);
		return entry;
	}

	beginEditGroup(label: string): boolean {
		if (this.openGroup) return false;
		this.openGroup = { label, entry: null };
		return true;
	}

	endEditGroup(): void {
		this.finaliseGroup();
	}

	private finaliseGroup(): void {
		this.openGroup = null;
	}

	/** Present-tense queries for hosts. */
	describe(): {
		readonly undoDepth: number;
		readonly redoDepth: number;
		readonly groupLabel: string | null;
	} {
		return {
			undoDepth: this.undoStack.length,
			redoDepth: this.redoStack.length,
			groupLabel: this.openGroup?.label ?? null,
		};
	}
}

/** Revision that an undo/redo re-apply will produce (documentation
 * helper — the session computes the real one). */
export function nextUndoRevision(
	current: ProjectRevision,
): ProjectRevision["counter"] {
	return current.counter + 1;
}
