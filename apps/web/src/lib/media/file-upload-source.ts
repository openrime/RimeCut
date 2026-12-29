import type { MediaSource } from "@rimecut/api";

export interface FileUploadSourceAdapter {
	pick(options: {
		accept?: string;
		multiple: boolean;
		input: HTMLInputElement;
		/** Native pickers complete once: locators avoid whole-file reads; files explicitly materialize bytes. */
		selectionMode?: "sources" | "files";
		onCancelled?: () => void;
		onError?: (error: unknown) => void;
		onFilesSelected?: (files: File[]) => void;
		onSourcesSelected?: (sources: MediaSource[]) => void;
	}): void | Promise<void>;
	normalize(files: File[]): MediaSource[] | Promise<MediaSource[]>;
}

export const fileUploadSource: FileUploadSourceAdapter = {
	pick: ({ accept, multiple, input }) => {
		input.accept = accept || "*";
		input.multiple = multiple;
		input.click();
	},
	normalize: (files) => files.map((file) => ({ kind: "file", file })),
};
