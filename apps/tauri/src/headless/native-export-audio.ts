import type {
	ExportJobRequest,
	MediaSourceDescriptor,
	ProjectDocument,
} from "@rimecut/api/headless";
import type { InvokeArgs, InvokeOptions } from "@tauri-apps/api/core";
import {
	createPageExportAudioSource,
	type ExportAudioFactory,
	type ExportAudioSamples,
} from "@/lib/headless/export-audio";
import type { MediaAsset } from "@/lib/media/types";
import { featureRegistry } from "@/lib/plugins/registry";
import type { SceneTracks } from "@/lib/timeline";
import type { TauriEventListen } from "./tauri-engine";

const RCA1_HEADER_BYTES = 20;
const RCA1_VERSION = 1;

export interface ExportAudioWindowEvent {
	readonly requestId: string;
	readonly sessionId: string;
	readonly jobId: string;
	readonly startSample: number;
	readonly sampleCount: number;
	readonly sampleRate: number;
}

export interface TauriExportAudioOpenInput {
	readonly sessionId: string;
	readonly jobId: string;
	readonly sceneId: string;
	readonly sampleRate: number;
	readonly document: ProjectDocument;
	readonly mediaSources: readonly MediaSourceDescriptor[];
}

export interface TauriExportAudioLease {
	readonly channels: number;
	dispose(): Promise<void>;
}

export interface TauriExportAudioBridge {
	shouldBind?(request?: ExportJobRequest): boolean;
	open(input: TauriExportAudioOpenInput): Promise<TauriExportAudioLease>;
}

export function encodeRca1AudioPacket(
	rendered: ExportAudioSamples,
	expectedSampleCount: number,
): Uint8Array<ArrayBuffer> {
	const { samples, numberOfChannels, sampleRate } = rendered;
	if (numberOfChannels < 1 || numberOfChannels > 8) {
		throw new Error(
			`Unsupported RCA1 channel count: ${String(numberOfChannels)}`,
		);
	}
	if (
		expectedSampleCount < 0 ||
		samples.length !== expectedSampleCount * numberOfChannels
	) {
		throw new Error(
			`Planar audio buffer length ${samples.length} does not match ${expectedSampleCount} * ${numberOfChannels}`,
		);
	}
	const byteLength =
		RCA1_HEADER_BYTES + expectedSampleCount * numberOfChannels * 4;
	const buffer = new ArrayBuffer(byteLength);
	const view = new DataView(buffer);
	// ASCII "RCA1"
	view.setUint8(0, 0x52);
	view.setUint8(1, 0x43);
	view.setUint8(2, 0x41);
	view.setUint8(3, 0x31);
	view.setUint32(4, RCA1_VERSION, true);
	view.setUint32(8, sampleRate >>> 0, true);
	view.setUint32(12, numberOfChannels >>> 0, true);
	view.setUint32(16, expectedSampleCount >>> 0, true);

	let offset = RCA1_HEADER_BYTES;
	for (let frame = 0; frame < expectedSampleCount; frame += 1) {
		for (let ch = 0; ch < numberOfChannels; ch += 1) {
			view.setFloat32(
				offset,
				samples[ch * expectedSampleCount + frame] ?? 0,
				true,
			);
			offset += 4;
		}
	}
	return new Uint8Array(buffer);
}

export async function resolveExportMediaAssets(
	sources: readonly MediaSourceDescriptor[],
	document?: ProjectDocument,
): Promise<MediaAsset[]> {
	const documentMedia = new Map(
		(document?.media ?? []).map((entry) => [entry.mediaId, entry.metadata]),
	);
	const assets: MediaAsset[] = [];
	for (const descriptor of sources) {
		const docMetadata = (documentMedia.get(descriptor.mediaId) ?? {}) as Record<
			string,
			unknown
		>;
		if (descriptor.kind === "pool") {
			const separator = descriptor.locator.indexOf("/");
			if (separator < 1) {
				throw new Error("pool locator must be projectId/mediaId");
			}
			const projectId = descriptor.locator.slice(0, separator);
			const mediaId = descriptor.locator.slice(separator + 1);
			const { storageService } = await import("@/services/storage/service");
			const stored = await storageService.loadMediaAsset({
				projectId,
				id: mediaId,
				forWorker: true,
			});
			if (!stored) {
				throw new Error(`media asset not found: ${descriptor.locator}`);
			}
			assets.push({
				...docMetadata,
				...stored,
				id: descriptor.mediaId,
			});
			continue;
		}
		if (
			descriptor.kind === "native-path" ||
			descriptor.kind === "app-container-path" ||
			descriptor.kind === "content-uri"
		) {
			const metadata = {
				...docMetadata,
				...((descriptor.telemetry ?? {}) as Record<string, unknown>),
			};
			const type: MediaAsset["type"] =
				metadata.type === "image" || metadata.type === "audio"
					? metadata.type
					: "video";
			const name =
				typeof metadata.name === "string" ? metadata.name : descriptor.mediaId;
			const size = typeof metadata.size === "number" ? metadata.size : 0;
			const lastModified =
				typeof metadata.lastModified === "number" ? metadata.lastModified : 0;
			const source =
				descriptor.kind === "content-uri"
					? {
							kind: "content-uri" as const,
							uri: descriptor.locator,
							capabilityId: descriptor.locator,
							grantDisposition: "ephemeral" as const,
							mimeType: descriptor.mimeType,
						}
					: {
							kind: descriptor.kind,
							path: descriptor.locator,
						};
			assets.push({
				...metadata,
				id: descriptor.mediaId,
				name,
				type,
				source,
				size,
				lastModified,
			});
		}
	}
	return assets;
}

function isSceneTracksPayload(
	payload: unknown,
): payload is { readonly tracks: SceneTracks } {
	if (typeof payload !== "object" || payload === null || !("tracks" in payload))
		return false;
	const tracks = (payload as { tracks?: unknown }).tracks;
	return typeof tracks === "object" && tracks !== null && "main" in tracks;
}

const WEB_CODEC_PROVIDER_ID = "org.rimecut.web-codec";

export function createTauriExportAudioBridge({
	invokeRaw,
	listen,
	createAudioSource = createPageExportAudioSource,
	resolveAssets = resolveExportMediaAssets,
}: {
	readonly invokeRaw: <T>(
		cmd: string,
		args?: InvokeArgs,
		options?: InvokeOptions,
	) => Promise<T>;
	readonly listen: TauriEventListen;
	readonly createAudioSource?: ExportAudioFactory;
	readonly resolveAssets?: (
		sources: readonly MediaSourceDescriptor[],
		document?: ProjectDocument,
	) => Promise<MediaAsset[]>;
}): TauriExportAudioBridge {
	return {
		shouldBind(request) {
			const explicit = request?.encoderConfig?.backend;
			if (explicit === "web" || explicit === WEB_CODEC_PROVIDER_ID)
				return false;
			const router = featureRegistry.getCodecBackendRouter();
			const encodeState = router.getSnapshot().encode;
			if (explicit && explicit !== "native") {
				const target =
					router.findByProviderId(explicit) ?? router.get(explicit);
				if (!target) return true;
				if (target.binding !== "native") return false;
				if (
					encodeState.selected === target.id &&
					encodeState.capabilities?.encode.audioMux === false
				) {
					return false;
				}
				return true;
			}
			if (explicit === "native") {
				if (encodeState.selected && encodeState.selected !== "web") {
					const selectedBackend = router.get(encodeState.selected);
					if (selectedBackend && selectedBackend.binding !== "native") {
						return false;
					}
					return (
						encodeState.capabilities?.encode.available !== false &&
						encodeState.capabilities?.encode.audioMux !== false
					);
				}
				return router.list().some((entry) => entry.binding === "native");
			}
			if (!encodeState.selected || encodeState.selected === "web") {
				return false;
			}
			const selectedBackend = router.get(encodeState.selected);
			if (selectedBackend && selectedBackend.binding !== "native") {
				return false;
			}
			return (
				encodeState.capabilities?.encode.available === true &&
				encodeState.capabilities.encode.audioMux === true
			);
		},
		async open(input) {
			const scene = input.document.scenes.find(
				(entry) => entry.sceneId === input.sceneId,
			);
			if (!scene || !isSceneTracksPayload(scene.payload)) {
				throw new Error(
					`Export scene tracks unavailable for audio mixing: ${input.sceneId}`,
				);
			}
			const mediaAssets = await resolveAssets(
				input.mediaSources,
				input.document,
			);
			const source = await createAudioSource({
				jobId: input.jobId,
				tracks: scene.payload.tracks,
				mediaAssets,
				sampleRate: input.sampleRate,
			});
			let closed = false;
			let disposal: Promise<void> | null = null;
			const inFlight = new Set<Promise<void>>();
			const eventName = `rimecut:headless:export-audio:${input.jobId}`;
			let unlisten: (() => Promise<void> | void) | null = null;
			try {
				unlisten = await listen<ExportAudioWindowEvent>(eventName, (req) => {
					if (closed || req.jobId !== input.jobId) return;
					const task = (async () => {
						try {
							const rendered = await source.renderSamples(
								req.startSample,
								req.sampleCount,
							);
							const packet = encodeRca1AudioPacket(rendered, req.sampleCount);
							await invokeRaw("headless_complete_export_audio", packet, {
								headers: {
									"x-session-id": req.sessionId,
									"x-job-id": req.jobId,
									"x-request-id": req.requestId,
								},
							});
						} catch (error) {
							const message =
								error instanceof Error ? error.message : String(error);
							await invokeRaw(
								"headless_complete_export_audio",
								new Uint8Array(),
								{
									headers: {
										"x-session-id": req.sessionId,
										"x-job-id": req.jobId,
										"x-request-id": req.requestId,
										"x-audio-error": message.replace(/[\r\n]+/g, " "),
									},
								},
							).catch(() => undefined);
						}
					})();
					inFlight.add(task);
					void task.finally(() => inFlight.delete(task));
				});
			} catch (error) {
				await source.dispose().catch(() => undefined);
				throw error;
			}

			return {
				channels: 2,
				dispose() {
					if (disposal) return disposal;
					closed = true;
					disposal = (async () => {
						try {
							await unlisten?.();
						} catch {
							// Best effort listener teardown.
						}
						await Promise.allSettled([...inFlight]);
						await source.dispose().catch(() => undefined);
					})();
					return disposal;
				},
			};
		},
	};
}
