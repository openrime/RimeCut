import type { EditorCore } from "@/core";
import type { MediaTime } from "@/lib/wasm";
import {
	buildPasteClipboardAction,
	copyClipboardEntry,
	type ClipboardEntry,
	type CopyContext,
	type PasteContext,
} from "@/lib/clipboard";
import type {
	AnimationPasteAction,
	ElementsPasteAction,
} from "@/lib/clipboard/types";

function isAnimationPasteAction(
	action: AnimationPasteAction | ElementsPasteAction,
): action is AnimationPasteAction {
	return action.kind === "animation-paste";
}

export class ClipboardManager {
	private entry: ClipboardEntry | null = null;
	private listeners = new Set<() => void>();

	constructor(private editor: EditorCore) {}

	getEntry(): ClipboardEntry | null {
		return this.entry ? structuredClone(this.entry) : null;
	}

	hasEntry(): boolean {
		return this.entry !== null;
	}

	copy(): boolean {
		const entry = copyClipboardEntry({
			context: this.getCopyContext(),
		});
		if (!entry) return false;
		this.entry = entry;
		this.notify();
		return true;
	}

	paste({ time }: { time?: MediaTime } = {}): boolean {
		if (!this.entry) return false;
		const action = buildPasteClipboardAction({
			entry: this.entry,
			context: this.getPasteContext({ time }),
		});
		if (!action) return false;
		if (isAnimationPasteAction(action)) {
			void this.editor.timeline
				.editAnimationIntents({
					edits: [
						{
							kind: "animation",
							action: "paste",
							trackId: action.trackId,
							elementId: action.elementId,
							items: action.items,
						},
					],
				})
				.catch((error) =>
					console.error("Clipboard timeline mutation failed:", error),
				);
			return true;
		}
		void this.editor.timeline
			.pasteElements({ time: action.time, items: action.items })
			.catch((error) =>
				console.error("Clipboard timeline mutation failed:", error),
			);
		return true;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private getCopyContext(): CopyContext {
		return {
			editor: this.editor,
			selectedElements: this.editor.selection.getSelectedElements(),
			selectedKeyframes: this.editor.selection.getSelectedKeyframes(),
		};
	}

	private getPasteContext({ time }: { time?: MediaTime }): PasteContext {
		return {
			editor: this.editor,
			selectedElements: this.editor.selection.getSelectedElements(),
			selectedKeyframes: this.editor.selection.getSelectedKeyframes(),
			time: time ?? this.editor.playback.getCurrentTime(),
		};
	}

	private notify(): void {
		this.listeners.forEach((listener) => {
			listener();
		});
	}
}
