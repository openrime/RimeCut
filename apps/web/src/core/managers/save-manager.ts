import type { EditorCore } from "@/core";

type SaveManagerOptions = {
	debounceMs?: number;
};

export class SaveManager {
	private debounceMs: number;
	private isPaused = false;
	private isSaving = false;
	private savePromise: Promise<void> | null = null;
	private hasPendingSave = false;
	private saveTimer: ReturnType<typeof setTimeout> | null = null;
	private unsubscribeHandlers: Array<() => void> = [];

	constructor(
		private editor: EditorCore,
		{ debounceMs = 800 }: SaveManagerOptions = {},
	) {
		this.debounceMs = debounceMs;
	}

	start(): void {
		if (this.unsubscribeHandlers.length > 0) return;

		this.unsubscribeHandlers = [
			this.editor.scenes.subscribe(() => {
				this.markDirty();
			}),
			this.editor.timeline.subscribe(() => {
				this.markDirty();
			}),
		];
	}

	stop(): void {
		for (const unsubscribe of this.unsubscribeHandlers) {
			unsubscribe();
		}
		this.unsubscribeHandlers = [];
		this.clearTimer();
	}

	pause(): void {
		this.isPaused = true;
	}

	resume(): void {
		this.isPaused = false;
		if (this.hasPendingSave) {
			this.queueSave();
		}
	}

	markDirty({ force = false }: { force?: boolean } = {}): void {
		if (this.isPaused && !force) return;
		this.hasPendingSave = true;
		this.queueSave();
	}

	async flush(): Promise<void> {
		this.hasPendingSave = true;
		while (await this.saveNow()) {}
	}

	getIsDirty(): boolean {
		return this.hasPendingSave || this.isSaving;
	}

	private queueSave(): void {
		if (this.isSaving) return;
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
		}
		this.saveTimer = setTimeout(() => {
			void this.saveNow().catch((error) => {
				console.error("Failed to save project:", error);
			});
		}, this.debounceMs);
	}

	private async saveNow(): Promise<boolean> {
		if (this.savePromise) {
			await this.savePromise;
			return true;
		}
		if (!this.hasPendingSave) return false;

		const activeProject = this.editor.project.getActiveOrNull();
		if (!activeProject) {
			this.hasPendingSave = false;
			this.clearTimer();
			return false;
		}
		if (this.editor.project.getIsLoading()) return false;
		if (this.editor.project.getMigrationState().isMigrating) return false;

		this.isSaving = true;
		this.hasPendingSave = false;
		this.clearTimer();
		const save = this.editor.project.saveCurrentProject();
		this.savePromise = save;
		try {
			await save;
		} catch (error) {
			this.hasPendingSave = true;
			throw error;
		} finally {
			this.isSaving = false;
			if (this.savePromise === save) this.savePromise = null;
			if (this.hasPendingSave) this.queueSave();
		}
		return true;
	}

	private clearTimer(): void {
		if (!this.saveTimer) return;
		clearTimeout(this.saveTimer);
		this.saveTimer = null;
	}
}
