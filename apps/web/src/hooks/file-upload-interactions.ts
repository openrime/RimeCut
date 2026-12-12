import type { MediaSource } from "@rimecut/api";

export interface FileUploadInteractionOptions {
	readonly isEditorDragActive: () => boolean;
	readonly setIsDragOver: (active: boolean) => void;
	readonly dragCounter: { current: number };
	readonly getMultiple?: () => boolean;
	readonly onFilesSelected?: (files: File[]) => void;
	readonly onSourcesSelected?: (sources: MediaSource[]) => void;
}

export function createFileUploadInteractions({
	isEditorDragActive,
	setIsDragOver,
	dragCounter,
	getMultiple = () => false,
	onFilesSelected,
	onSourcesSelected,
}: FileUploadInteractionOptions) {
	const containsFiles = (dataTransfer: DataTransfer) =>
		!isEditorDragActive() && dataTransfer.types.includes("Files");

	function handleDragEnter(event: React.DragEvent): void {
		event.preventDefault();
		if (!containsFiles(event.dataTransfer)) return;
		dragCounter.current += 1;
		setIsDragOver(true);
	}

	function handleDragOver(event: React.DragEvent): void {
		event.preventDefault();
		if (!containsFiles(event.dataTransfer)) return;
	}

	function handleDragLeave(event: React.DragEvent): void {
		event.preventDefault();
		if (!containsFiles(event.dataTransfer)) return;
		dragCounter.current -= 1;
		if (dragCounter.current === 0) setIsDragOver(false);
	}

	function handleDrop(event: React.DragEvent): void {
		event.preventDefault();
		setIsDragOver(false);
		dragCounter.current = 0;
		if (!containsFiles(event.dataTransfer)) return;
		const files = Array.from(event.dataTransfer.files);
		const selected = getMultiple() ? files : files.slice(0, 1);
		if (selected.length === 0) return;
		onFilesSelected?.(selected);
		onSourcesSelected?.(selected.map((file) => ({ kind: "file", file })));
	}

	return { handleDragEnter, handleDragOver, handleDragLeave, handleDrop };
}
