import { open } from "@tauri-apps/plugin-dialog";
import { tempDir } from "@tauri-apps/api/path";
import { mediaFormatRegistry } from "@/lib/plugins/format-registry";
import { invokeCommand } from "./commands";

declare const __TAURI_PLATFORM__: string;
const IS_IOS = __TAURI_PLATFORM__ === "ios";
const IS_ANDROID = __TAURI_PLATFORM__ === "android";

const AUDIO_FILTERS = [
	{ name: "Audio", extensions: ["mp3", "wav", "ogg", "aac", "flac"] },
];

const IMAGE_FILTERS = [
	{ name: "Image", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg"] },
];

function getVideoFilters() {
	return mediaFormatRegistry
		.getFileDialogFilters()
		.filter((filter) => filter.name === "video");
}

function getMediaFilters() {
	const videoExtensions = getVideoFilters().flatMap(
		(filter) => filter.extensions,
	);
	return [
		{
			name: "Media",
			extensions: [
				...new Set([
					...videoExtensions,
					...AUDIO_FILTERS[0].extensions,
					...IMAGE_FILTERS[0].extensions,
				]),
			],
		},
		...getVideoFilters(),
		...AUDIO_FILTERS,
		...IMAGE_FILTERS,
	];
}

const PROJECT_FILTERS = [
	{ name: "RimeCut Project", extensions: ["rimecut", "json"] },
];

export async function openMediaFiles() {
	return open({
		multiple: true,
		filters: import.meta.env.DEV ? undefined : getMediaFilters(),
		title: "Import Media",
	});
}

export async function openVideoFiles() {
	return open({
		multiple: true,
		filters: import.meta.env.DEV ? undefined : getVideoFilters(),
		title: "Import Video",
	});
}

export async function openAudioFiles() {
	return open({
		multiple: true,
		filters: AUDIO_FILTERS,
		title: "Import Audio",
	});
}

export async function openImageFiles() {
	return open({
		multiple: true,
		filters: IMAGE_FILTERS,
		title: "Import Image",
	});
}

export async function openProjectFile() {
	return open({
		multiple: false,
		filters: PROJECT_FILTERS,
		title: "Open Project",
	});
}

export async function saveExportDialog(
	defaultName: string,
	imageExtension?: string,
) {
	if (
		(!imageExtension && IS_IOS) ||
		document.body.dataset.testSuppressDownload === "true"
	) {
		let tmp = await tempDir();
		if (!tmp.endsWith("/")) tmp += "/";
		const ts = Date.now();
		const ext = defaultName.split(".").pop() ?? "mp4";
		const outputPath = `${tmp}export_${ts}.${ext}`;
		if (document.body.dataset.testSuppressDownload === "true") {
			document.body.dataset.testExportPath = outputPath;
		}
		return outputPath;
	}
	if (IS_ANDROID) {
		const normalizedImageExt = imageExtension?.toLowerCase();
		const mimeType = normalizedImageExt
			? normalizedImageExt === "jpg" || normalizedImageExt === "jpeg"
				? "image/jpeg"
				: `image/${normalizedImageExt}`
			: "video/mp4";
		try {
			return await invokeCommand<string>("android_pick_export", {
				defaultName,
				mimeType,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (
				message.includes("export target cancelled") ||
				message.includes("stale activity callback")
			) {
				return null;
			}
			throw error;
		}
	}
	return invokeCommand<string | null>("dialog_pick_save_path", {
		defaultPath: defaultName,
		filters: imageExtension
			? [{ name: "Image", extensions: [imageExtension] }]
			: [{ name: "MP4 Video", extensions: ["mp4"] }],
		title: imageExtension ? "Export Image" : "Export Video",
	});
}

export async function saveProjectDialog(defaultName: string) {
	return invokeCommand<string | null>("dialog_pick_save_path", {
		defaultPath: defaultName,
		filters: PROJECT_FILTERS,
		title: "Save Project",
	});
}
