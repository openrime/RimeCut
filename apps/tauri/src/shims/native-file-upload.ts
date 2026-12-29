import type { MediaSource } from "@rimecut/api";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { readFile } from "@tauri-apps/plugin-fs";
import { invokeCommand } from "../tauri/commands";
import { mediaFormatRegistry } from "@/lib/plugins/format-registry";
import type { FileUploadSourceAdapter } from "@/lib/media/file-upload-source";
declare const __TAURI_PLATFORM__: string;
const IS_ANDROID = __TAURI_PLATFORM__ === "android";
const MAX_CALLBACK_FILE_BYTES = 16 * 1024 * 1024;
const E2E_NATIVE_PATH_MIME = "application/x-rimecut-e2e-native-path";
const BASE_MEDIA_EXTENSIONS = [
	"mp4",
	"webm",
	"mov",
	"avi",
	"mkv",
	"osv",
	"insv",
	"mp3",
	"wav",
	"ogg",
	"aac",
	"flac",
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"svg",
];

interface AndroidMediaGrant {
	uri: string;
	capabilityId: string;
	grantDisposition: "persisted" | "ephemeral" | "not-persistable";
	displayName?: string;
	mimeType?: string;
	size?: number;
}

function getDialogFilters() {
	const registered = mediaFormatRegistry.getFileDialogFilters();
	const extensions = new Set(BASE_MEDIA_EXTENSIONS);
	for (const filter of registered)
		for (const ext of filter.extensions) extensions.add(ext.toLowerCase());
	return [{ name: "Media", extensions: Array.from(extensions) }];
}

async function grantAsFile(grant: AndroidMediaGrant): Promise<File> {
	const size =
		grant.size ??
		(await invokeCommand<number>("android_media_source_size", {
			uri: grant.uri,
		}));
	if (size > MAX_CALLBACK_FILE_BYTES)
		throw new Error(
			`Android picker source is too large for File-only import (${size} bytes)`,
		);
	const bytes = await invokeCommand<ArrayBuffer>("android_read_media_range", {
		uri: grant.uri,
		start: 0,
		end: size,
	});
	return new File([bytes], grant.displayName ?? "file", {
		type: grant.mimeType,
	});
}

export const fileUploadSource: FileUploadSourceAdapter = {
	async pick({
		accept,
		multiple,
		input,
		onFilesSelected,
		onSourcesSelected,
		selectionMode,
		onCancelled,
		onError,
	}) {
		void input;
		// A native locator and a File are alternative completion modes.
		const useFiles =
			selectionMode === "files" || (!selectionMode && !onSourcesSelected);
		const capturePath = import.meta.env.VITE_RIMECUT_CAPTURE_MEDIA_PATH;
		if (capturePath) {
			await invoke("media_allow_path", { path: capturePath });
			if (useFiles)
				onFilesSelected?.([
					new File(
						[await readFile(capturePath)],
						capturePath.split(/[\\/]/).pop() || "file",
					),
				]);
			else onSourcesSelected?.([{ kind: "native-path", path: capturePath }]);
			return;
		}
		if (IS_ANDROID) {
			try {
				const mimeTypes = accept
					?.split(",")
					.map((v) => v.trim())
					.filter((v) => v.includes("/"));
				const grants = await invokeCommand<AndroidMediaGrant[]>(
					"android_pick_media",
					{ multiple, mimeTypes: mimeTypes?.length ? mimeTypes : ["*/*"] },
				);
				if (!grants.length) {
					onCancelled?.();
					return;
				}
				if (!useFiles)
					onSourcesSelected?.(
						grants.map((g) => ({
							kind: "content-uri",
							uri: g.uri,
							capabilityId: g.capabilityId,
							grantDisposition: g.grantDisposition,
							displayName: g.displayName,
							mimeType: g.mimeType,
							size: g.size,
						})),
					);
				if (useFiles && onFilesSelected)
					onFilesSelected(await Promise.all(grants.map(grantAsFile)));
			} catch (err) {
				if (onError) {
					onError(err);
					return;
				}
				console.error("[native-file-upload] Android picker error:", err);
			}
			return;
		}
		try {
			const selected = await open({
				multiple,
				filters: accept
					?.split(",")
					.every((entry) => entry.trim().startsWith("."))
					? [
							{
								name: "Files",
								extensions: accept
									.split(",")
									.map((entry) => entry.trim().slice(1)),
							},
						]
					: import.meta.env.DEV
						? undefined
						: getDialogFilters(),
				title: "Import Media",
			});
			if (!selected || (Array.isArray(selected) && !selected.length)) {
				onCancelled?.();
				return;
			}
			const paths = (Array.isArray(selected) ? selected : [selected]).map(
				(p) =>
					p.startsWith("file://") ? decodeURIComponent(new URL(p).pathname) : p,
			);
			if (!useFiles)
				onSourcesSelected?.(
					paths.map((path) => ({ kind: "native-path", path })),
				);
			if (useFiles && onFilesSelected)
				onFilesSelected(
					await Promise.all(
						paths.map(
							async (path) =>
								new File(
									[await readFile(path)],
									path.split(/[\\/]/).pop() || "file",
								),
						),
					),
				);
		} catch (err) {
			if (onError) {
				onError(err);
				return;
			}
			console.error("[native-file-upload] dialog error:", err);
		}
	},
	async normalize(files): Promise<MediaSource[]> {
		return Promise.all(
			files.map(async (file) => {
				if (file.type !== E2E_NATIVE_PATH_MIME)
					return { kind: "file" as const, file };
				const path = await invoke<string>("e2e_resolve_fixture", {
					fixtureName: file.name,
				});
				return { kind: "native-path" as const, path };
			}),
		);
	},
};
