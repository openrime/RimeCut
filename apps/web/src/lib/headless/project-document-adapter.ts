import {
	normalizeProviderDocument,
	normalizeProviderId,
	PROJECT_SCHEMA_VERSION,
	type ProjectDocument,
	type ProjectSceneRef,
	type ProviderSelection,
	type ProviderSet,
	type RimeCutPlatform,
} from "@rimecut/api/headless";
import { canonicalJsonStringify } from "@rimecut/api/headless/host";
import type { TProject } from "@/lib/project/types";
import type { ProjectProviderState } from "@rimecut/api";
import type { MediaAsset } from "@/lib/media/types";
import { normalizeStoredDocumentBundle } from "@/lib/project/provider-migration";
import { mediaAssetToProjectSource } from "./media-source-adapter";
import { portableMediaMetadata } from "./portable-media-metadata";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import { initializeVideoFrameTimes } from "@rimecut/media-telemetry";

export async function projectToHeadlessDocument(
	project: TProject,
	platform: RimeCutPlatform,
	mediaAssets: readonly MediaAsset[] = [],
): Promise<ProjectDocument> {
	await initializeVideoFrameTimes();
	if (project.headlessDocumentBundle) {
		// The canonical checkpoint is authoritative: stale TProject mirrors
		// never fill or override it. Only identities are normalized.
		const bundle = normalizeStoredDocumentBundle(
			project.headlessDocumentBundle,
			project.metadata.id,
		);
		const document = structuredClone(bundle.document);
		const videoCodecs = new Map(
			mediaAssets.flatMap((asset) =>
				asset.videoCodec ? [[asset.id, asset.videoCodec] as const] : [],
			),
		);
		const media = document.media?.map((reference) => {
			const videoCodec = videoCodecs.get(reference.mediaId);
			if (!videoCodec || reference.metadata.videoCodec === videoCodec)
				return reference;
			return { ...reference, metadata: { ...reference.metadata, videoCodec } };
		});
		assertNoBinaryPayload(document);
		return normalizeProviderDocument({
			...document,
			...(media ? { media } : {}),
			metadata: {
				...document.metadata,
				host: { ...document.metadata.host, platform },
			},
		});
	}
	const scenes: ProjectSceneRef[] = [];
	for (const scene of project.scenes) {
		assertNoBinaryPayload(scene);
		const payload = JSON.parse(
			JSON.stringify(scene),
		) as ProjectSceneRef["payload"];
		scenes.push({
			sceneId: scene.id,
			ownerFeatureId: "rimecut.timeline",
			payloadSchemaVersion: 1,
			payloadHash: await sha256(canonicalJsonStringify(payload)),
			payload,
		});
	}
	const mutableProviders: Record<string, ProviderSelection> = {};
	for (const [capability, selection] of Object.entries<
		ProjectProviderState["providers"][string]
	>(project.providers ?? {})) {
		// providerConfig is keyed by provider id (packages/api/src/
		// project-provider.ts), not by capability. Read the config that
		// belongs to the selected provider and carry the complete opaque
		// value through instead of flattening it.
		const providerId = normalizeProviderId(selection.providerId);
		const config =
			project.providerConfig?.[providerId] ??
			project.providerConfig?.[selection.providerId];
		mutableProviders[capability] = {
			providerId,
			capabilityVersion: selection.capabilityVersion,
			config:
				config && typeof config === "object"
					? (structuredClone(config) as unknown as Readonly<
							Record<string, unknown>
						>)
					: undefined,
		};
	}
	const providers: ProviderSet = mutableProviders;
	const media = mediaAssets.map((asset) => ({
		mediaId: asset.id,
		descriptorVersion: 1,
		source: mediaAssetToProjectSource(project.metadata.id, asset),
		metadata: portableMediaMetadata(asset),
	}));
	const snapshotWithoutRevision = {
		projectId: project.metadata.id,
		schemaVersion: PROJECT_SCHEMA_VERSION,
		metadata: {
			title: project.metadata.name,
			createdAtMs: project.metadata.createdAt.getTime(),
			updatedAtMs: project.metadata.updatedAt.getTime(),
			host: { platform, appVersion: "0.4.0" },
		},
		providers,
		timeline: {
			durationMicroseconds: Math.round(
				(Number(project.metadata.duration) * 1_000_000) / TICKS_PER_SECOND,
			),
			frameRateNumerator: project.settings.fps.numerator,
			frameRateDenominator: project.settings.fps.denominator,
			sampleRate: 48_000,
			channels: 2,
		},
		renderSettings: {
			width: project.settings.canvasSize.width,
			height: project.settings.canvasSize.height,
			background: structuredClone(
				project.settings.background,
			) as unknown as Readonly<Record<string, unknown>>,
			...(Object.hasOwn(project.settings, "canvasSizeMode")
				? { canvasSizeMode: project.settings.canvasSizeMode }
				: {}),
			...(Object.hasOwn(project.settings, "lastCustomCanvasSize")
				? {
						lastCustomCanvasSize:
							project.settings.lastCustomCanvasSize == null
								? project.settings.lastCustomCanvasSize
								: { ...structuredClone(project.settings.lastCustomCanvasSize) },
					}
				: {}),
			...(Object.hasOwn(project.settings, "originalCanvasSize")
				? {
						originalCanvasSize:
							project.settings.originalCanvasSize == null
								? project.settings.originalCanvasSize
								: { ...structuredClone(project.settings.originalCanvasSize) },
					}
				: {}),
			...(Object.hasOwn(project.settings, "extensions")
				? { extensions: structuredClone(project.settings.extensions) }
				: {}),
		},
		media,
		scenes,
		currentSceneId: project.currentSceneId,
	};
	return {
		...snapshotWithoutRevision,
		revision: {
			counter: 0,
			hash: await sha256(canonicalJsonStringify(snapshotWithoutRevision)),
		},
	};
}

function assertNoBinaryPayload(value: unknown): void {
	if (typeof value === "string" && /^data:(image|video|audio)\//i.test(value)) {
		throw new Error("binary data URL cannot enter ProjectDocument");
	}
	if (!value || typeof value !== "object") return;
	for (const [key, child] of Object.entries(value)) {
		if (/^(pixels|bitmap|rawPixels|pixelData|rgba|rgba8|bytes)$/i.test(key)) {
			throw new Error(`pixel field cannot enter ProjectDocument: ${key}`);
		}
		assertNoBinaryPayload(child);
	}
}

async function sha256(value: string): Promise<string> {
	const bytes = new TextEncoder().encode(value);
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}
