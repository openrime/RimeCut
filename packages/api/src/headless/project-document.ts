import type { MediaSourceKind } from "./portable-media";

/**
 * Serialised project document + provider lock
 * (docs/rimecut-refactor.md §11 "provider lockfile", §14.3.1).
 *
 * The document is deliberately shallow: scene payloads live behind
 * `ProjectSceneRef` so a plugin can persist its own `payload`
 * blob without leaking React state or DOM handles into the
 * session contract. The revision counter is monotonic and drives
 * the `project-revision-stale` gate in §14.3.2.
 */

/** Durable canonical checkpoint; runtime resources and Session undo stacks are host-independent and excluded. */
export interface ProjectDocumentBundle {
	readonly bundleVersion: 1;
	readonly document: ProjectDocument;
}

export interface ProjectForkIdentity {
	readonly projectId: string;
	readonly title: string;
	readonly createdAtMs: number;
	readonly updatedAtMs: number;
}

export interface ProjectDocument {
	readonly [key: string]: unknown;
	readonly projectId: string;
	readonly schemaVersion: number;
	readonly revision: ProjectRevision;
	readonly metadata: ProjectMetadata;
	readonly providers: ProviderSet;
	readonly timeline: ProjectTimeline;
	readonly renderSettings?: ProjectRenderSettings;
	readonly currentSceneId?: string;
	readonly media?: readonly ProjectMediaRef[];
	readonly scenes: readonly ProjectSceneRef[];
}

export interface ProjectCanvasSize {
	readonly [key: string]: unknown;
	readonly width: number;
	readonly height: number;
}

export type ProjectCanvasSizeMode = "preset" | "custom";

export interface ProjectRenderSettings {
	readonly [key: string]: unknown;
	readonly width: number;
	readonly height: number;
	readonly background: Readonly<Record<string, unknown>>;
	readonly canvasSizeMode?: ProjectCanvasSizeMode;
	readonly lastCustomCanvasSize?: ProjectCanvasSize | null;
	readonly originalCanvasSize?: ProjectCanvasSize | null;
	readonly extensions?: Readonly<Record<string, unknown>>;
}

export interface ProjectRevision {
	/** Monotonically increasing revision. Increments on every applied command. */
	readonly counter: number;
	/**
	 * SHA-256 of the canonical JSON of the last applied command,
	 * used to reject stale commands from parallel authors.
	 */
	readonly hash: string;
}

export interface ProjectMetadata {
	readonly [key: string]: unknown;
	readonly title: string;
	readonly createdAtMs: number;
	readonly updatedAtMs: number;
	readonly host: {
		readonly [key: string]: unknown;
		readonly platform: string;
		readonly appVersion: string;
	};
}

export interface ProjectTimeline {
	readonly [key: string]: unknown;
	readonly durationMicroseconds: number;
	readonly frameRateNumerator: number;
	readonly frameRateDenominator: number;
	readonly sampleRate: number;
	readonly channels: number;
}

export interface ProjectSceneRef {
	readonly [key: string]: unknown;
	readonly sceneId: string;
	readonly ownerFeatureId: string;
	readonly payloadSchemaVersion: number;
	readonly payloadHash: string;
	/** Opaque scene payload persisted by the owning feature. */
	readonly payload: Readonly<Record<string, unknown>>;
}

/** Durable source identity; a locator is never a host file-access grant. */
export interface ProjectMediaSource {
	readonly version: 1;
	readonly kind: MediaSourceKind;
	readonly locator: string;
}

export interface ProjectMediaRef {
	readonly [key: string]: unknown;
	readonly mediaId: string;
	readonly descriptorVersion: number;
	readonly source?: ProjectMediaSource;
	readonly metadata: Readonly<Record<string, unknown>>;
}

/**
 * User- or project-level provider selection. `providerId` MUST be a
 * reverse-DNS id (`org.rimecut.web-codec`, `com.example.pro-codec`).
 * `capabilityVersion` mirrors the `/vN` suffix of the capability id
 * so a session pinned to `runtime.media.codec/v1` still resolves
 * even if `/v2` ships later.
 */
export interface ProviderSelection {
	readonly [key: string]: unknown;
	readonly providerId: string;
	readonly capabilityVersion: string;
	/**
	 * Opaque provider config persisted verbatim; the loader validates
	 * against the provider's `configSchema` before activation.
	 */
	readonly config?: Readonly<Record<string, unknown>>;
}

/**
 * Provider lock persisted with the project. Capability id →
 * `ProviderSelection`. The default set shipped by `@rimecut/api`
 * (`DEFAULT_PUBLIC_PROVIDER_SET`) applies whenever a capability id
 * is missing here.
 */
export type ProviderSet = Readonly<Record<string, ProviderSelection>>;
