import type { MediaFormatRegistration } from "@rimecut/api";
import { injectionDispatcher } from "./dispatcher";

const BUILTIN_FORMAT: MediaFormatRegistration = {
	extensions: [".mp4", ".webm", ".mov", ".avi", ".mkv", ".m4v", ".mts"],
	mimeTypes: ["video/mp4", "video/webm", "video/quicktime"],
	mediaType: "video",
	container: "common",
};

class MediaFormatRegistry {
	private extensionMap = new Map<string, MediaFormatRegistration>();

	build(): void {
		this.extensionMap.clear();
		this.register(BUILTIN_FORMAT);
		for (const registration of injectionDispatcher.dispatch(
			"media.formatRegister",
			undefined,
		)) {
			this.register(registration);
		}
	}

	register(registration: MediaFormatRegistration): void {
		for (const extension of registration.extensions) {
			const normalized = normalizeExtension(extension);
			if (normalized) this.extensionMap.set(normalized, registration);
		}
	}

	getMediaType(fileName: string): "video" | "image" | "audio" | undefined {
		return this.extensionMap.get(getExtension(fileName))?.mediaType;
	}

	getPresets(fileName: string): Readonly<Record<string, unknown>> | undefined {
		return this.extensionMap.get(getExtension(fileName))?.presets;
	}

	getAcceptString(): string {
		return [...this.extensionMap.keys()].join(",");
	}

	getFileDialogFilters(): Array<{ name: string; extensions: string[] }> {
		const groups = new Map<string, string[]>();
		for (const [extension, registration] of this.extensionMap) {
			const extensions = groups.get(registration.mediaType) ?? [];
			extensions.push(extension.slice(1));
			groups.set(registration.mediaType, extensions);
		}
		return Array.from(groups, ([name, extensions]) => ({ name, extensions }));
	}
}

function getExtension(fileName: string): string {
	return normalizeExtension(fileName.slice(fileName.lastIndexOf("."))) ?? "";
}

function normalizeExtension(extension: string): string | undefined {
	const normalized = extension.trim().toLowerCase();
	if (!normalized || normalized === "." || normalized.includes("/"))
		return undefined;
	return normalized.startsWith(".") ? normalized : `.${normalized}`;
}

export const mediaFormatRegistry = new MediaFormatRegistry();
