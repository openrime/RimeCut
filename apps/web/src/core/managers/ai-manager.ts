import type { EditorCore } from "@/core";

export class AIManager {
	private listeners = new Set<() => void>();

	constructor(_editor: EditorCore) {
		// Will be used in Phase 2 for tool calling + editor context injection
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private notify(): void {
		for (const fn of this.listeners) {
			fn();
		}
	}
}
