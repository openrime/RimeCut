import type { HeadlessSession, ProjectDocument } from "@rimecut/api/headless";
import type { MediaAsset } from "@/lib/media/types";
import { mediaAssetToProjectSource } from "./media-source-adapter";
import { hashFile } from "./media-recovery";
import { parseProjectFileJson, serializeProjectFileJson } from "rimecut-wasm";

/** Runtime objects must be rejected before JSON.stringify can erase their type. */
function assertJsonData(value: unknown, seen = new Set<object>()): void {
	if (value === null || typeof value === "string" || typeof value === "boolean")
		return;
	if (typeof value === "number" && Number.isFinite(value)) return;
	if (typeof value !== "object")
		throw new Error("Project files require JSON data");
	if (seen.has(value)) throw new Error("Cyclic project data");
	if (
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) !== Object.prototype &&
		Object.getPrototypeOf(value) !== null
	)
		throw new Error(
			"Runtime objects and binary media cannot enter a project file",
		);
	seen.add(value);
	for (const child of Object.values(value)) {
		if (child !== undefined) assertJsonData(child, seen);
	}
	seen.delete(value);
}

export function parseProjectFile(text: string): ProjectDocument {
	return JSON.parse(parseProjectFileJson(text)) as ProjectDocument;
}

import { initializeVideoFrameTimes } from "@rimecut/media-telemetry";

export async function captureProjectFile(
	session: HeadlessSession,
	projectId: string,
	includeLocators = true,
	assets: readonly MediaAsset[] = [],
): Promise<string> {
	await initializeVideoFrameTimes();
	if (session.describe().projectId !== projectId)
		throw new Error("Project Session changed");
	let document = await session.snapshot();
	if (
		document.projectId !== projectId ||
		session.describe().projectId !== projectId
	)
		throw new Error("Project Session changed while capturing the snapshot");
	if (includeLocators) {
		const byId = new Map(assets.map((asset) => [asset.id, asset]));
		const media = await Promise.all(
			(document.media ?? []).map(async (ref) => {
				const asset = byId.get(ref.mediaId);
				if (!asset) {
					if (ref.source?.locator) return ref;
					throw new Error(
						`Cannot export media locator: ${ref.mediaId}. Reconnect this media or export without locators.`,
					);
				}
				const source = mediaAssetToProjectSource(projectId, asset);
				if (!source.locator.trim())
					throw new Error(`Empty media locator: ${ref.mediaId}`);
				return {
					...ref,
					source,
					metadata: {
						...ref.metadata,
						name: asset.name,
						type: asset.type,
						size: asset.size,
						lastModified: asset.lastModified,
						...(asset.source.kind === "file"
							? { localSourceSha256: await hashFile(asset.source.file) }
							: {}),
					},
				};
			}),
		);
		document = { ...document, media };
	}
	assertJsonData(document);
	return serializeProjectFileJson(JSON.stringify(document), includeLocators);
}
