import type { EditorCore } from "@/core";
import type { EditorSelectionSnapshot } from "@/lib/selection/editor-selection";
import { removeElementTrackingHistory } from "@/lib/tracking/tracking-history";
import { useTrackingStore } from "@/lib/tracking/tracking-store";
import type { ProjectCommandResult } from "@rimecut/api/headless";
import type { HeadlessProjectAdapter } from "./headless-project-adapter";
import { isEditorOperationLocked } from "@/lib/editor-operation-lock";

interface CommandHistoryEntry {
	previousSelection: EditorSelectionSnapshot;
	selectionOverride?: EditorSelectionSnapshot;
	protocolEdit: true;
	protocolToken?: string;
	protocolHistoryOwner?: symbol;
	protocolProjectId?: string;
	previousSceneId?: string;
	sceneId?: string;
	deletedElementIds?: readonly string[];
}

export class CommandManager {
	public isRippleEnabled = false;
	private history: CommandHistoryEntry[] = [];
	private redoStack: CommandHistoryEntry[] = [];

	constructor(private editor: EditorCore) {}

	pushProtocolEdit(
		selection?: {
			previousSelection: EditorSelectionSnapshot;
			selectionOverride: EditorSelectionSnapshot;
			deletedElementIds?: readonly string[];
		},
		origin?: {
			adapter: HeadlessProjectAdapter;
			projectId: string;
			sceneId: string;
			undoToken: string;
			previousSelection: EditorSelectionSnapshot;
		},
	): void {
		const adapter = origin?.adapter ?? this.editor.scenes.getHeadlessAdapter();
		const state = adapter?.getHistoryState?.();
		const token = origin?.undoToken ?? state?.undoToken;
		const sceneId =
			origin?.sceneId ?? this.editor.scenes.getActiveSceneOrNull()?.id;
		const top = this.history.at(-1);
		if (
			token &&
			top?.protocolToken === token &&
			top.protocolHistoryOwner === adapter?.historyOwner
		) {
			top.selectionOverride =
				selection?.selectionOverride ?? this.getSelectionSnapshot();
			top.deletedElementIds = [
				...new Set([
					...(top.deletedElementIds ?? []),
					...(selection?.deletedElementIds ?? []),
				]),
			];
			this.redoStack = [];
			return;
		}
		this.history.push({
			previousSelection:
				selection?.previousSelection ??
				origin?.previousSelection ??
				this.getSelectionSnapshot(),
			selectionOverride: selection?.selectionOverride,
			deletedElementIds: selection?.deletedElementIds,
			protocolEdit: true,
			protocolToken: token,
			protocolHistoryOwner: adapter?.historyOwner,
			protocolProjectId:
				origin?.projectId ??
				this.editor.project?.getActiveOrNull?.()?.metadata?.id,
			previousSceneId: sceneId,
			sceneId,
		});
		this.redoStack = [];
	}

	pushProjectTransaction(
		result: Extract<ProjectCommandResult, { status: "applied" }>,
		selection?: {
			previousSelection: EditorSelectionSnapshot;
			selectionOverride: EditorSelectionSnapshot;
			previousSceneId?: string;
			sceneId?: string;
		},
	): void {
		if (!result.undoToken) return;
		if (!result.history || result.history.undoToken !== result.undoToken)
			throw new Error(
				"Project transaction is missing its authoritative history identity",
			);
		const adapter = this.editor.scenes.getHeadlessAdapter();
		if (!adapter)
			throw new Error("Project transaction history requires an active Session");
		const currentSelection = this.getSelectionSnapshot();
		this.history.push({
			protocolEdit: true,
			protocolToken: result.undoToken,
			protocolHistoryOwner: adapter.historyOwner,
			protocolProjectId: result.document.projectId,
			previousSceneId:
				selection?.previousSceneId ??
				this.editor.scenes.getActiveSceneOrNull()?.id,
			sceneId:
				selection?.sceneId ?? this.editor.scenes.getActiveSceneOrNull()?.id,
			previousSelection: selection?.previousSelection ?? currentSelection,
			selectionOverride: selection?.selectionOverride ?? currentSelection,
		});
		this.redoStack = [];
	}

	clearRedo(): void {
		this.redoStack = [];
	}

	async undo(): Promise<void> {
		if (isEditorOperationLocked()) return;
		const entry = this.history.at(-1);
		if (!entry) return;
		if (!(await this.forwardProtocolUndoRedo("undo", entry))) return;
		if (
			entry.selectionOverride !== undefined &&
			(!entry.previousSceneId ||
				entry.previousSceneId === this.editor.scenes.getActiveSceneOrNull()?.id)
		) {
			this.editor.selection.restoreSnapshot({
				snapshot: entry.previousSelection,
			});
		}
		this.history.pop();
		this.redoStack.push(entry);
	}

	async redo(): Promise<void> {
		if (isEditorOperationLocked()) return;
		const entry = this.redoStack.at(-1);
		if (!entry) return;
		if (!(await this.forwardProtocolUndoRedo("redo", entry))) return;
		for (const elementId of entry.deletedElementIds ?? []) {
			removeElementTrackingHistory(elementId);
			useTrackingStore.getState().removeElementResults(elementId);
		}
		if (
			entry.selectionOverride !== undefined &&
			(!entry.sceneId ||
				entry.sceneId === this.editor.scenes.getActiveSceneOrNull()?.id)
		) {
			this.editor.selection.restoreSnapshot({
				snapshot: entry.selectionOverride,
			});
		}
		this.redoStack.pop();
		this.history.push(entry);
	}

	private async forwardProtocolUndoRedo(
		direction: "undo" | "redo",
		entry: CommandHistoryEntry,
	): Promise<boolean> {
		const adapter = this.editor.scenes.getHeadlessAdapter();
		if (!adapter) return false;
		const projectId = this.editor.project?.getActiveOrNull?.()?.metadata?.id;
		if (entry.protocolHistoryOwner !== adapter.historyOwner) return false;
		if (entry.protocolProjectId && entry.protocolProjectId !== projectId)
			return false;
		const history = adapter.getHistoryState?.();
		const token =
			direction === "undo" ? history?.undoToken : history?.redoToken;
		if (entry.protocolToken && token && entry.protocolToken !== token)
			return false;
		const result =
			direction === "undo"
				? await adapter.undoTimelineEdit()
				: await adapter.redoTimelineEdit();
		if (
			this.editor.scenes.getHeadlessAdapter()?.historyOwner !==
				adapter.historyOwner ||
			this.editor.project?.getActiveOrNull?.()?.metadata?.id !== projectId
		)
			return false;
		return result.status === "applied" || result.status === "unchanged";
	}

	canUndo(): boolean {
		return this.history.length > 0;
	}

	canRedo(): boolean {
		return this.redoStack.length > 0;
	}

	get historyLength(): number {
		return this.history.length;
	}

	clear(): void {
		this.history = [];
		this.redoStack = [];
	}

	getHistoryEntries(): ReadonlyArray<CommandHistoryEntry> {
		return this.history;
	}

	getRedoEntries(): ReadonlyArray<CommandHistoryEntry> {
		return this.redoStack;
	}

	restore({
		history,
		redoStack,
	}: {
		history: CommandHistoryEntry[];
		redoStack: CommandHistoryEntry[];
	}): void {
		this.history = history;
		this.redoStack = redoStack;
	}

	private getSelectionSnapshot(): EditorSelectionSnapshot {
		return this.editor.selection.getSnapshot();
	}
}
