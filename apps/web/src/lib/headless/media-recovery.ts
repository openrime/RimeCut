import type { ProjectDocument, ProjectMediaRef } from "@rimecut/api/headless";
import type { MediaAsset } from "@/lib/media/types";
import { mediaInputSourceAdapter } from "@/lib/media/input-source";
import { storageService } from "@/services/storage/service";
import { authorizeProjectMediaLocator } from "@/services/storage/project-file-io";
import type { MediaAssetData } from "@/services/storage/types";

interface RecoveryResult {
	mediaId: string;
	restored: boolean;
	reason?: string;
}

/**
 * Reconnects project media after a fork/import. Locators are hints only:
 * pool references are checked against the source project's stored identity,
 * while external sources must pass the host's normal probe/grant boundary.
 */
export async function recoverImportedMedia({
	document,
	projectId,
}: {
	document: ProjectDocument;
	projectId: string;
}): Promise<RecoveryResult[]> {
	const media = document.media ?? [];
	const filesystemLocators = media.flatMap((ref) =>
		ref.source &&
		requiresFilesystemAuthorization(ref.source.kind, ref.source.locator) &&
		asMediaMetadata(ref)
			? [ref.source.locator]
			: [],
	);
	const filesystemAuthorized =
		filesystemLocators.length > 0
			? await authorizeProjectMediaLocator(filesystemLocators)
			: false;
	return Promise.all(
		media.map((ref) => recoverMediaRef(ref, projectId, filesystemAuthorized)),
	);
}

async function recoverMediaRef(
	ref: ProjectMediaRef,
	projectId: string,
	authorized: boolean,
): Promise<RecoveryResult> {
	try {
		if (!ref.source)
			return { mediaId: ref.mediaId, restored: false, reason: "no source" };
		const metadata = asMediaMetadata(ref);
		if (!metadata) {
			return {
				mediaId: ref.mediaId,
				restored: false,
				reason: "invalid metadata",
			};
		}

		if (ref.source.kind === "pool") {
			const source = parsePoolLocator(ref.source.locator, ref.mediaId);
			if (
				!source ||
				typeof ref.metadata.localSourceSha256 !== "string" ||
				!/^[a-f0-9]{64}$/.test(ref.metadata.localSourceSha256)
			) {
				return {
					mediaId: ref.mediaId,
					restored: false,
					reason: "invalid pool locator",
				};
			}
			const state = await storageService.captureMediaAssetState(source);
			if (
				!state.file ||
				!state.metadata ||
				state.metadata.source ||
				!matchesIdentity(state.metadata, metadata, ref.mediaId) ||
				typeof ref.metadata.localSourceSha256 !== "string" ||
				(await hashFile(state.file)) !== ref.metadata.localSourceSha256
			) {
				return {
					mediaId: ref.mediaId,
					restored: false,
					reason: "pool identity or bytes missing",
				};
			}
			await storageService.saveMediaAsset({
				projectId,
				mediaAsset: {
					...metadata,
					id: ref.mediaId,
					type: metadata.type,
					source: { kind: "file", file: state.file },
				},
			});
			return { mediaId: ref.mediaId, restored: true };
		}

		if (!isExternalSource(ref.source.kind)) {
			return {
				mediaId: ref.mediaId,
				restored: false,
				reason: "unsupported source",
			};
		}
		if (
			requiresFilesystemAuthorization(ref.source.kind, ref.source.locator) &&
			!authorized
		) {
			return {
				mediaId: ref.mediaId,
				restored: false,
				reason: "source permission declined",
			};
		}
		const source = sourceFromLocator(ref);
		const size = await mediaInputSourceAdapter.getSize(source);
		if (metadata.size > 0 && size !== metadata.size) {
			return {
				mediaId: ref.mediaId,
				restored: false,
				reason: "source identity mismatch",
			};
		}
		const probe = await mediaInputSourceAdapter.readRange(
			source,
			0,
			Math.min(size, 4096),
		);
		if (size <= 0 || probe.length !== Math.min(size, 4096))
			throw new Error("Source unreadable");
		await storageService.saveMediaAsset({
			projectId,
			mediaAsset: { ...metadata, id: ref.mediaId, type: metadata.type, source },
			metadataOnly: true,
		});
		return { mediaId: ref.mediaId, restored: true };
	} catch (error) {
		return {
			mediaId: ref.mediaId,
			restored: false,
			reason: error instanceof Error ? error.message : String(error),
		};
	}
}

function parsePoolLocator(
	locator: string,
	mediaId: string,
): { projectId: string; id: string } | null {
	const separator = locator.indexOf("/");
	if (separator <= 0 || separator === locator.length - 1) return null;
	const projectId = locator.slice(0, separator);
	const id = locator.slice(separator + 1);
	const safe = (value: string) =>
		/^[a-zA-Z0-9_-]+$/.test(value) && value !== "." && value !== "..";
	return id === mediaId && safe(projectId) && safe(id)
		? { projectId, id }
		: null;
}

function isExternalSource(
	kind: string,
): kind is "native-path" | "app-container-path" | "content-uri" {
	return (
		kind === "native-path" ||
		kind === "app-container-path" ||
		kind === "content-uri"
	);
}

function requiresFilesystemAuthorization(
	kind: string,
	locator: string,
): boolean {
	if (kind !== "native-path" && kind !== "app-container-path") return false;
	return !/^(?:recording:|content:)/i.test(locator);
}

function sourceFromLocator(ref: ProjectMediaRef): MediaAsset["source"] {
	if (!ref.source) throw new Error("Missing source");
	const { kind, locator } = ref.source;
	if (kind === "native-path" || kind === "app-container-path")
		return { kind, path: locator };
	if (kind === "content-uri")
		return {
			kind,
			uri: locator,
			capabilityId: locator,
			grantDisposition: "ephemeral",
		};
	throw new Error("Unsupported source locator");
}

function asMediaMetadata(
	ref: ProjectMediaRef,
): Pick<MediaAssetData, "name" | "type" | "size" | "lastModified"> | null {
	const value = ref.metadata;
	if (
		typeof value.name !== "string" ||
		!(
			value.type === "video" ||
			value.type === "audio" ||
			value.type === "image"
		) ||
		typeof value.size !== "number" ||
		typeof value.lastModified !== "number"
	)
		return null;
	return {
		...value,
		name: value.name,
		type: value.type as MediaAssetData["type"],
		size: value.size,
		lastModified: value.lastModified,
	};
}

function matchesIdentity(
	stored: MediaAssetData,
	expected: Pick<MediaAssetData, "name" | "type" | "size" | "lastModified">,
	mediaId: string,
): boolean {
	return (
		stored.id === mediaId &&
		stored.name === expected.name &&
		stored.type === expected.type &&
		stored.size === expected.size &&
		stored.lastModified === expected.lastModified
	);
}

export async function hashFile(file: File): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		await file.arrayBuffer(),
	);
	return Array.from(new Uint8Array(digest), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
}
