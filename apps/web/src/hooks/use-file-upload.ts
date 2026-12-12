import type { MediaSource } from "@rimecut/api";
import { useState, useRef } from "react";
import { fileUploadSource } from "@/lib/media/file-upload-source";
import { createFileUploadInteractions } from "./file-upload-interactions";
import { useEditor } from "@/hooks/use-editor";

interface UseFileUploadOptions {
	accept?: string;
	multiple?: boolean;
	onFilesSelected?: (files: File[]) => void;
	onSourcesSelected?: (sources: MediaSource[]) => void;
}

export function useFileUpload({
	accept,
	multiple,
	onFilesSelected,
	onSourcesSelected,
}: UseFileUploadOptions = {}) {
	const editor = useEditor();
	const [isDragOver, setIsDragOver] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const dragCounter = useRef(0);
	const interactions = createFileUploadInteractions({
		isEditorDragActive: () => editor.timeline.dragSource.isActive(),
		setIsDragOver,
		dragCounter,
		getMultiple: () => multiple ?? false,
		onFilesSelected,
		onSourcesSelected,
	});

	function openFilePicker() {
		if (!inputRef.current) return;

		void fileUploadSource.pick({
			input: inputRef.current,
			accept,
			multiple: multiple || false,
			onFilesSelected,
			onSourcesSelected,
		});
	}

	async function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
		const input = event.target;
		const files = Array.from(input.files ?? []);
		try {
			if (files.length > 0) {
				const sources = await fileUploadSource.normalize(files);
				onFilesSelected?.(files);
				onSourcesSelected?.(sources);
			}
		} finally {
			input.value = "";
		}
	}

	return {
		isDragOver,
		openFilePicker,
		fileInputProps: {
			ref: inputRef,
			type: "file",
			accept,
			style: { display: "none" },
			onChange: handleFileChange,
		},
		dragProps: {
			onDragEnter: interactions.handleDragEnter,
			onDragOver: interactions.handleDragOver,
			onDragLeave: interactions.handleDragLeave,
			onDrop: interactions.handleDrop,
		},
	};
}
