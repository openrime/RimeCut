import type { MediaSource } from "@rimecut/api";
import type { TemplateDefinition, TemplateAsset } from "@/lib/templates/types";
import { isMissingTemplateThumbnail } from "@/lib/templates/preview-source";
import { templateToManifest } from "@/lib/templates/template-pack";
import { openTemplateArchiveSink } from "@/services/template/template-file-saver";
import { StreamingZipWriter } from "@/lib/templates/rimt-archive";
import {
	collectUsedRanges,
	remapSceneForPackedRanges,
	type SourceRange,
} from "@/lib/templates/pack-ranges";
import { encodeTemplateMediaRanges } from "@/lib/templates/encode-ranges";
import { storageService } from "@/services/storage/service";
import { resolveTemplateAssetBlob } from "@/lib/templates/asset-source";

/**
 * `.rimt` template export.
 *
 * Templates are apply-oriented artifacts: media is packaged as the
 * timeline-used ranges only, encoded fresh through the export encoder
 * pipeline — never as the raw source. Splitting an 8 GB panorama to its
 * first 30 s produces a ~30 s encoded MP4 in the archive, and no buffer
 * proportional to the source or archive size is ever allocated.
 *
 * Flow: manifest + remapped scene first, then per-asset encoded bytes
 * streamed into STORE entries, then the central directory. The byte sink is
 * host-provided (File System Access writable on Web, positioned fs-plugin
 * writes on Tauri), the same destination shape the export save path uses.
 */

/** Coarse save-stage progress for UI. `fraction` is 0..1 across the whole
 * export; `stage` names the current phase. */
export interface TemplateExportStage {
	stage: "collecting" | "encoding" | "writing" | "finalizing";
	/** 0..1 overall progress. */
	fraction: number;
	/** Human label for the asset being encoded, when applicable. */
	assetName?: string;
}

export async function exportTemplate(
	template: TemplateDefinition,
	onStage?: (progress: TemplateExportStage) => void,
): Promise<void> {
	const filename = `${sanitizeFilename(template.name)}.rimt`;
	onStage?.({ stage: "collecting", fraction: 0.02 });
	const sink = await openTemplateArchiveSink(filename);

	try {
		const zip = new StreamingZipWriter(sink);

		// Packed ranges per mediaId, from the scene as saved in the library
		// (which is what the template applies).
		const packMap = collectUsedRanges(template.scene);
		// Live per-asset encode progress mapped onto the overall fraction;
		// weights are finalized after resolution (see encodeShare below).
		const assetProgress = new Map<string, number>();
		const packedSources = await resolvePackedSources(
			template,
			packMap,
			(mediaId, fraction) => assetProgress.set(mediaId, fraction),
		);
		onStage?.({ stage: "collecting", fraction: 0.05 });

		// Scene copy with trims remapped onto the encoded timelines.
		const scene = remapSceneForPackedRanges({
			scene: template.scene,
			packMap,
		});

		const manifestAssets: TemplateAsset[] = template.assets.map((asset) => {
			if (!packedSources.has(asset.id)) return asset;
			// Encoded asset: reference metadata only — real size/CRC live in
			// the archive's central directory; `importTemplate` re-embeds.
			// Audio is encoded as AAC in an MP4 container, matching the
			// packaged `.mp4` entry both ends use for every encoded asset.
			return {
				...asset,
				size: undefined,
				mimeType: "video/mp4",
				url: undefined,
				embedded: undefined,
				sourceProjectId: undefined,
			};
		});

		const manifest = templateToManifest({
			...template,
			assets: manifestAssets,
			scene,
		});
		await zip.writeBytes(
			"manifest.json",
			new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
		);
		await zip.writeBytes(
			"scene.json",
			new TextEncoder().encode(JSON.stringify(scene, null, 2)),
		);

		// Never package the generic placeholder image — it would masquerade
		// as a real thumbnail on re-import and block poster re-derivation.
		if (!isMissingTemplateThumbnail(template.thumbnail)) {
			try {
				const response = await fetch(template.thumbnail);
				if (response.ok) {
					await zip.writeBytes(
						"thumbnail.webp",
						new Uint8Array(await response.arrayBuffer()),
					);
				}
			} catch {
				// A missing thumbnail must not make the template unavailable.
			}
		}

		// Encoding dominates save time; weights: collect 5%, encode 85%
		// (evenly across encoded assets), archive write 5%, commit 5%.
		const encodedIds = template.assets
			.filter((asset) => packedSources.has(asset.id))
			.map((asset) => asset.id);
		const encodeShare = encodedIds.length > 0 ? 0.85 / encodedIds.length : 0;
		const encodeBase = 0.05;
		const assetNameById = new Map(
			template.assets.map((asset) => [asset.id, asset.name]),
		);
		let reported = -1;
		const reportEncode = () => {
			const sum = encodedIds.reduce(
				(acc, id) => acc + (assetProgress.get(id) ?? 0),
				0,
			);
			const fraction = encodeBase + encodeShare * sum;
			if (fraction > reported) {
				reported = fraction;
				const current = encodedIds.find(
					(id) => (assetProgress.get(id) ?? 0) < 1,
				);
				onStage?.({
					stage: "encoding",
					fraction,
					assetName: current
						? assetNameById.get(current)
						: assetNameById.get(encodedIds[0]),
				});
			}
		};
		// The pump only runs while writeFile iterates; report from the
		// progress map as it fills in, then a final stage tick per asset.
		const progressTimer = setInterval(reportEncode, 250);
		try {
			for (const asset of template.assets) {
				if (asset.placeholder) continue;
				const packed = packedSources.get(asset.id);
				if (packed) {
					// Video and audio both encode into MP4 containers; import
					// resolves assets/<id>.mp4 for encoded media.
					await zip.writeFile(`assets/${asset.id}.mp4`, packed.chunks);
					assetProgress.set(asset.id, 1);
					reportEncode();
					continue;
				}
				if (asset.embedded) {
					await zip.writeBytes(
						`assets/${asset.id}.${extensionForType(asset.type)}`,
						embeddedBytes(asset.embedded),
					);
					continue;
				}
				// Non-embedded image (over the embed threshold): package the
				// original bytes; images are self-contained, not range-encoded.
				if (asset.type === "image") {
					try {
						const blob = await resolveTemplateAssetBlob({
							asset,
							loadMediaAsset: (projectId, id) =>
								storageService.loadMediaAsset({ projectId, id }),
						});
						if (blob) {
							await zip.writeFile(
								`assets/${asset.id}.webp`,
								blob.stream() as unknown as AsyncIterable<Uint8Array>,
							);
						}
					} catch {
						// An unavailable optional asset stays as manifest metadata.
					}
				}
			}
		} finally {
			clearInterval(progressTimer);
		}

		await zip.close();
		onStage?.({ stage: "writing", fraction: 0.95 });
		await sink.commit();
		onStage?.({ stage: "finalizing", fraction: 1 });
	} catch (error) {
		await sink.discard();
		throw error;
	}
}

interface PackedAssetSource {
	chunks: AsyncIterable<Uint8Array>;
}

/**
 * Resolves the origin media source per packed mediaId. Encoding starts
 * lazily when the zip entry pump iterates `chunks`; backpressure propagates
 * from the archive sink into the encoder through the chunk pump.
 * `onAssetProgress(mediaId, fraction)` receives live per-asset progress.
 */
async function resolvePackedSources(
	template: TemplateDefinition,
	packMap: Map<string, SourceRange[]>,
	onAssetProgress?: (mediaId: string, fraction: number) => void,
): Promise<Map<string, PackedAssetSource>> {
	const results = new Map<string, PackedAssetSource>();
	const activeProjectId = template.assets.find(
		(asset) => asset.sourceProjectId,
	)?.sourceProjectId;
	if (!activeProjectId) return results;

	for (const [mediaId, ranges] of packMap) {
		if (ranges.length === 0) continue;
		const mediaAsset = await storageService.loadMediaAsset({
			projectId: activeProjectId,
			id: mediaId,
		});
		if (!mediaAsset || mediaAsset.type === "image") continue; // embedded as-is

		results.set(mediaId, {
			chunks: encodeAssetChunks(
				mediaAsset.source,
				ranges,
				onAssetProgress
					? (fraction) => onAssetProgress(mediaId, fraction)
					: undefined,
			),
		});
	}
	return results;
}

/**
 * Single-producer pump: `onChunk` resolves only once the consumer has taken
 * the chunk, so the encoder stalls while the archive sink is busy — memory
 * stays bounded at one in-flight chunk regardless of media size.
 */
function encodeAssetChunks(
	source: MediaSource,
	ranges: SourceRange[],
	onProgress?: (fraction: number) => void,
): AsyncIterable<Uint8Array> {
	return {
		[Symbol.asyncIterator]() {
			const queue: Uint8Array[] = [];
			let notify: (() => void) | null = null;
			let release: (() => void) | null = null;
			let finished = false;
			let failure: unknown = null;
			let failed = false;

			const encodePromise = encodeTemplateMediaRanges({
				source,
				ranges,
				onProgress,
				onChunk: (chunk) =>
					new Promise<void>((resolve) => {
						queue.push(chunk);
						release = resolve;
						notify?.();
						notify = null;
					}),
			}).then(
				() => {
					finished = true;
					notify?.();
					notify = null;
				},
				(error) => {
					failure = error;
					failed = true;
					notify?.();
					notify = null;
				},
			);

			return {
				async next(): Promise<IteratorResult<Uint8Array>> {
					while (true) {
						if (queue.length > 0) {
							const value = queue.shift();
							if (value === undefined) continue;
							const resolveRelease = release;
							release = null;
							resolveRelease?.();
							return { done: false, value };
						}
						if (failed) throw failure;
						if (finished) {
							await encodePromise;
							return { done: true, value: undefined };
						}
						await new Promise<void>((resolve) => {
							notify = resolve;
						});
						notify = null;
					}
				},
			};
		},
	};
}

function embeddedBytes(dataUri: string): Uint8Array {
	const match = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(dataUri);
	if (!match) throw new Error("Malformed embedded data URI");
	const [, , , payload] = match;
	if (!match[2]) {
		return new TextEncoder().encode(decodeURIComponent(payload));
	}
	const binary = atob(payload);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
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

function sanitizeFilename(name: string): string {
	return name.replace(/[^a-zA-Z0-9一-鿿_-]/g, "_").slice(0, 64);
}
