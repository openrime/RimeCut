import type { TemplateDefinition } from "@/lib/templates/types";
import type { TScene } from "@/lib/timeline/types";
import { manifestToPartialTemplate } from "@/lib/templates/template-pack";
import type { TemplatePackManifest } from "@/lib/templates/template-pack";

export interface ImportResult {
	success: boolean;
	template?: TemplateDefinition;
	error?: string;
}

const ZIP_MAGIC = [0x50, 0x4b];

export async function importTemplate(file: File): Promise<ImportResult> {
	try {
		const header = new Uint8Array(await file.slice(0, 2).arrayBuffer());
		const isZip = header[0] === ZIP_MAGIC[0] && header[1] === ZIP_MAGIC[1];

		if (isZip) {
			return importFromZip(file);
		}
		return importFromJson(file);
	} catch (err) {
		return {
			success: false,
			error: err instanceof Error ? err.message : "Import failed",
		};
	}
}

async function importFromZip(file: File): Promise<ImportResult> {
	const { default: JSZip } = await import("jszip");
	const zip = await JSZip.loadAsync(file);

	const manifestFile = zip.file("manifest.json");
	if (!manifestFile) {
		return { success: false, error: "Missing manifest.json" };
	}
	const manifestText = await manifestFile.async("text");
	const manifest: TemplatePackManifest = JSON.parse(manifestText);

	const sceneFile = zip.file("scene.json");
	if (!sceneFile) {
		return { success: false, error: "Missing scene.json" };
	}
	const sceneText = await sceneFile.async("text");
	const scene: TScene = JSON.parse(sceneText);

	let thumbnail = "";
	const thumbFile = zip.file("thumbnail.webp");
	if (thumbFile) {
		const blob = await thumbFile.async("blob");
		thumbnail = URL.createObjectURL(blob);
	}

	const partial = manifestToPartialTemplate(manifest);

	for (const asset of partial.assets) {
		const ext = extensionForType(asset.type);
		const assetFile = zip.file(`assets/${asset.id}.${ext}`);
		if (assetFile) {
			const blob = await assetFile.async("blob");
			const dataUri = await blobToDataUri(blob);
			asset.embedded = dataUri;
			asset.url = undefined;
		}
	}

	const template: TemplateDefinition = {
		...partial,
		scene,
		thumbnail,
		source: "community",
	};

	return { success: true, template };
}

async function importFromJson(file: File): Promise<ImportResult> {
	const text = await file.text();
	const data = JSON.parse(text);

	if (!data.manifest || !data.scene) {
		return {
			success: false,
			error: "Invalid .rimt format: missing manifest or scene",
		};
	}

	const template: TemplateDefinition = {
		id: data.manifest.id ?? `tpl-import-${Date.now()}`,
		version: data.manifest.version ?? 1,
		name: data.manifest.name ?? file.name,
		description: data.manifest.description ?? "",
		thumbnail: data.manifest.thumbnail ?? "",
		tags: data.manifest.tags ?? [],
		category: data.manifest.category ?? "intro",
		level: data.manifest.level ?? "template",
		duration: data.manifest.duration ?? 0,
		aspectRatio: data.manifest.aspectRatio ?? "16:9",
		params: data.params ?? [],
		scene: data.scene,
		elements: data.elements,
		effectChain: data.effectChain,
		assets: data.assets ?? [],
		source: "community",
		createdAt: new Date().toISOString(),
	};

	return { success: true, template };
}

export async function importFromFolder(
	dirHandle: FileSystemDirectoryHandle,
): Promise<ImportResult> {
	try {
		let rimtFile: FileSystemFileHandle | null = null;
		for await (const [name, handle] of dirHandle.entries()) {
			if (handle.kind === "file" && name.endsWith(".rimt")) {
				rimtFile = handle as FileSystemFileHandle;
				break;
			}
		}

		if (!rimtFile) {
			return {
				success: false,
				error: "No .rimt file found in folder",
			};
		}

		const file = await rimtFile.getFile();

		const result = await importFromJson(file);
		if (!result.success || !result.template) return result;

		let assetsDir: FileSystemDirectoryHandle | null = null;
		try {
			assetsDir = await dirHandle.getDirectoryHandle("assets");
		} catch {
			// no assets directory
		}

		if (assetsDir && result.template.assets.length > 0) {
			for (const asset of result.template.assets) {
				const ext = extensionForType(asset.type);
				try {
					const fileHandle = await assetsDir.getFileHandle(
						`${asset.id}.${ext}`,
					);
					const assetFile = await fileHandle.getFile();
					const dataUri = await blobToDataUri(assetFile);
					asset.embedded = dataUri;
					asset.url = undefined;
				} catch {
					// asset not found — skip
				}
			}
		}

		let thumbnailUrl = "";
		try {
			const thumbHandle = await dirHandle.getFileHandle("thumbnail.webp");
			const thumbFile = await thumbHandle.getFile();
			thumbnailUrl = URL.createObjectURL(thumbFile);
		} catch {
			// no thumbnail
		}
		if (thumbnailUrl) {
			result.template.thumbnail = thumbnailUrl;
		}

		return result;
	} catch (err) {
		return {
			success: false,
			error: err instanceof Error ? err.message : "Folder import failed",
		};
	}
}

export function openFileDialog(): Promise<File | null> {
	return new Promise((resolve) => {
		const input = document.createElement("input");
		input.type = "file";
		input.accept = ".rimt,.rimetemplate,.zip";
		input.onchange = () => {
			const file = input.files?.[0] ?? null;
			resolve(file);
		};
		input.click();
	});
}

export async function openFolderDialog(): Promise<ImportResult> {
	if (!("showDirectoryPicker" in window)) {
		return {
			success: false,
			error: "Folder import requires File System Access API support",
		};
	}
	try {
		const dirHandle = await (
			window as unknown as {
				showDirectoryPicker: () => Promise<FileSystemDirectoryHandle>;
			}
		).showDirectoryPicker();
		return importFromFolder(dirHandle);
	} catch (err) {
		if (err instanceof DOMException && err.name === "AbortError") {
			return { success: false, error: "Cancelled" };
		}
		return {
			success: false,
			error: err instanceof Error ? err.message : "Failed to open folder",
		};
	}
}

function extensionForType(type: string): string {
	switch (type) {
		case "image":
			return "webp";
		case "video":
			return "mp4";
		case "audio":
			return "mp3";
		case "font":
			return "woff2";
		case "lut":
			return "cube";
		default:
			return "bin";
	}
}

function blobToDataUri(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result as string);
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});
}
