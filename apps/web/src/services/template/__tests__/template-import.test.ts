import { expect, spyOn, test } from "bun:test";
import { Buffer } from "node:buffer";
import JSZip from "jszip";
import type { TScene } from "@/lib/timeline/types";
import type { TemplatePackManifest } from "@/lib/templates/template-pack";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import { importTemplate } from "../template-import";

// JSZip reads File inputs through the browser FileReader boundary.
class ArchiveFileReader {
	result: ArrayBuffer | null = null;
	error: unknown;
	onload: ((event: { target: ArchiveFileReader }) => void) | null = null;
	onerror: ((error: unknown) => void) | null = null;

	readAsArrayBuffer(blob: Blob): void {
		void blob.arrayBuffer().then(
			(result) => {
				this.result = result;
				this.onload?.({ target: this });
			},
			(error) => {
				this.error = error;
				this.onerror?.(error);
			},
		);
	}
}

test.each([
	false,
	true,
])("imports a real video archive without cold decoding (packaged artwork: %s)", async (hasArtwork) => {
	const video = await Bun.file(
		new URL(
			"../../../../../../tests/ui_automation/fixtures/test-video.mp4",
			import.meta.url,
		),
	).arrayBuffer();
	const manifest: TemplatePackManifest = {
		version: 1,
		id: "preview-first-template",
		name: "Preview first",
		description: "",
		category: "intro",
		tags: [],
		level: "template",
		duration: 1,
		aspectRatio: "16:9",
		params: [],
		assets: [
			{
				id: "video",
				name: "video.mp4",
				type: "video",
				placeholder: false,
				embedded: `data:video/mp4;base64,${Buffer.from(video).toString("base64")}`,
			},
		],
		source: "community",
		createdAt: "2026-11-09T00:00:00.000Z",
	};
	const scene: TScene = {
		id: "scene",
		name: "Scene",
		isMain: true,
		bookmarks: [],
		createdAt: new Date(0),
		updatedAt: new Date(0),
		tracks: {
			main: {
				id: "main",
				name: "Main",
				type: "video",
				elements: [],
				muted: false,
				hidden: false,
			},
			overlay: [],
			audio: [],
		},
	};
	const archive = new JSZip();
	archive.file("manifest.json", JSON.stringify(manifest));
	archive.file("scene.json", JSON.stringify(scene));
	if (hasArtwork) archive.file("thumbnail.webp", new Uint8Array([1, 2, 3]));
	const file = new File(
		[await archive.generateAsync({ type: "arraybuffer" })],
		"preview-first.rimt",
	);
	const originalReader = Object.getOwnPropertyDescriptor(
		globalThis,
		"FileReader",
	);
	Object.defineProperty(globalThis, "FileReader", {
		configurable: true,
		value: ArchiveFileReader,
	});
	const coldInput = spyOn(mediaInputSourceAdapter, "create").mockImplementation(
		() => {
			throw new Error("Import must not initialize a decorative video decoder");
		},
	);
	let thumbnail: string | undefined;
	try {
		const result = await importTemplate(file);
		expect(result.success).toBe(true);
		expect(result.template?.assets).toEqual(manifest.assets);
		expect(result.template?.scene.id).toBe("scene");
		thumbnail = result.template?.thumbnail;
		if (hasArtwork) {
			expect(thumbnail?.startsWith("blob:")).toBe(true);
			if (!thumbnail) throw new Error("Packaged artwork was not restored");
			const restored = await (await fetch(thumbnail)).arrayBuffer();
			expect(new Uint8Array(restored)).toEqual(new Uint8Array([1, 2, 3]));
		} else {
			expect(thumbnail).toBe("");
		}
		expect(coldInput).not.toHaveBeenCalled();
	} finally {
		if (thumbnail?.startsWith("blob:")) URL.revokeObjectURL(thumbnail);
		coldInput.mockRestore();
		if (originalReader)
			Object.defineProperty(globalThis, "FileReader", originalReader);
		else Reflect.deleteProperty(globalThis, "FileReader");
	}
});
