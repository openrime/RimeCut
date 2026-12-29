import type { MediaSource } from "@rimecut/api";
import { fileUploadSource } from "@/lib/media/file-upload-source";

/** File selection stays in the host; media bytes and credentials never enter tool results. */
export function pickHostFiles(
	accept: string,
	multiple = false,
	selectionMode: "sources" | "files" = "sources",
): Promise<MediaSource[]> {
	if (typeof document === "undefined")
		return Promise.reject(
			new Error("File selection requires the editor surface."),
		);
	return new Promise((resolve, reject) => {
		const input = document.createElement("input");
		input.type = "file";
		input.hidden = true;
		document.body.append(input);
		let settled = false;
		const fail = (error: unknown) => {
			if (!settled) {
				settled = true;
				input.remove();
				reject(error);
			}
		};
		const finish = (sources: MediaSource[]) => {
			if (!settled) {
				settled = true;
				input.remove();
				resolve(sources);
			}
		};
		input.oncancel = () => finish([]);
		input.onchange = () => {
			const files = Array.from(input.files ?? []);
			void Promise.resolve()
				.then(() =>
					selectionMode === "files"
						? files.map((file) => ({ kind: "file" as const, file }))
						: fileUploadSource.normalize(files),
				)
				.then(finish, fail);
		};
		try {
			Promise.resolve(
				fileUploadSource.pick({
					accept,
					multiple,
					input,
					selectionMode,
					onCancelled: () => finish([]),
					onError: fail,
					onSourcesSelected: selectionMode === "sources" ? finish : undefined,
					onFilesSelected:
						selectionMode === "files"
							? (files) => {
									void Promise.resolve()
										.then(() =>
											selectionMode === "files"
												? files.map((file) => ({ kind: "file" as const, file }))
												: fileUploadSource.normalize(files),
										)
										.then(finish, fail);
								}
							: undefined,
				}),
			).catch(fail);
		} catch (error) {
			fail(error);
		}
	});
}
