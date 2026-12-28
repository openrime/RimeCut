import type {
	ProjectCanvasSize,
	ProjectCanvasSizeMode,
	ProjectDocument,
	ProjectMediaRef,
	ProjectSceneRef,
} from "./project-document";
import type { TimelineBatchOperation } from "./timeline-command";
import { parseTimelineEditCommand } from "./timeline-command";

/** Independent of timeline command and document schema versions. */
export const PROJECT_TRANSACTION_PAYLOAD_VERSION = 2 as const;
export const PROJECT_TRANSACTION_PAYLOAD_VERSIONS = [1, 2] as const;

export type ProjectTransactionPayloadVersion =
	(typeof PROJECT_TRANSACTION_PAYLOAD_VERSIONS)[number];

export type ProjectTransactionHistory = "record" | "none";

export interface ProjectSettingsUpdates {
	readonly frameRateNumerator?: number;
	readonly frameRateDenominator?: number;
	readonly width?: number;
	readonly height?: number;
	readonly background?: Readonly<Record<string, unknown>>;
	readonly canvasSizeMode?: ProjectCanvasSizeMode;
	readonly lastCustomCanvasSize?: ProjectCanvasSize | null;
	readonly originalCanvasSize?: ProjectCanvasSize | null;
	readonly extensions?: Readonly<Record<string, unknown>>;
}

export interface ProjectMetadataUpdates {
	readonly title?: string;
	readonly updatedAtMs?: number;
}

export type ProjectTransactionOperation =
	| {
			readonly op: "scene.create";
			readonly sceneId: string;
			readonly mainTrackId: string;
			readonly name: string;
			readonly isMain: boolean;
			readonly createdAt: string;
			readonly updatedAt: string;
	  }
	| { readonly op: "scene.insert"; readonly scene: ProjectSceneRef }
	| { readonly op: "scene.replace-content"; readonly scene: ProjectSceneRef }
	| {
			readonly op: "scene.rename";
			readonly sceneId: string;
			readonly name: string;
			readonly updatedAt: string;
	  }
	| { readonly op: "scene.remove"; readonly sceneIds: readonly string[] }
	| {
			readonly op: "scene.reorder";
			readonly fromIndex: number;
			readonly toIndex: number;
	  }
	| {
			readonly op: "scene.repair";
			readonly createMain?: {
				readonly sceneId: string;
				readonly mainTrackId: string;
				readonly createdAt: string;
				readonly updatedAt: string;
			};
	  }
	| { readonly op: "scene.set-current"; readonly sceneId: string }
	| {
			readonly op: "project.update-settings";
			readonly updates: ProjectSettingsUpdates;
	  }
	| {
			readonly op: "project.update-metadata";
			readonly updates: ProjectMetadataUpdates;
	  }
	| { readonly op: "media.import"; readonly media: ProjectMediaRef }
	| { readonly op: "media.remove"; readonly mediaIds: readonly string[] }
	| {
			readonly op: "scene.edit-timeline";
			readonly sceneId: string;
			readonly operations: readonly TimelineBatchOperation[];
	  };

export interface ProjectTransactionPayload
	extends Readonly<Record<string, unknown>> {
	readonly payloadVersion: ProjectTransactionPayloadVersion;
	readonly history: ProjectTransactionHistory;
	readonly operations: readonly ProjectTransactionOperation[];
}

/** Distinguishes an absent property from a present JSON null. */
export type DocumentValuePresence =
	| { readonly present: false }
	| { readonly present: true; readonly value: unknown };

/** Executor-generated owned-path change; never accepted as a command operation. */
export interface GeneratedDocumentChange {
	readonly path: string;
	readonly before: DocumentValuePresence;
	readonly after: DocumentValuePresence;
}

export interface DocumentDelta {
	readonly changes: readonly GeneratedDocumentChange[];
}

/** The pure executor does not allocate revisions or mutate session history. */
export type ProjectTransactionExecution =
	| { readonly status: "unchanged" }
	| {
			readonly status: "changed";
			readonly document: ProjectDocument;
			readonly delta: DocumentDelta;
	  };

export interface ProjectTransactionRejection {
	readonly status: "rejected";
	readonly operationIndex?: number;
	readonly reason: string;
	readonly detail: string;
}

export type ProjectTransactionOutcome =
	| ProjectTransactionExecution
	| ProjectTransactionRejection;

export type ProjectTransactionExecutor = (
	document: ProjectDocument,
	payload: unknown,
) => Promise<ProjectTransactionOutcome>;

export interface ProjectHistoryState {
	readonly undoDepth: number;
	readonly redoDepth: number;
	readonly undoToken?: string;
	readonly redoToken?: string;
}

const MAX_OPERATIONS = 1024;
const OPERATION_FIELDS: Readonly<Record<string, readonly string[]>> = {
	"scene.create": [
		"op",
		"sceneId",
		"mainTrackId",
		"name",
		"isMain",
		"createdAt",
		"updatedAt",
	],
	"scene.insert": ["op", "scene"],
	"scene.replace-content": ["op", "scene"],
	"scene.rename": ["op", "sceneId", "name", "updatedAt"],
	"scene.remove": ["op", "sceneIds"],
	"scene.reorder": ["op", "fromIndex", "toIndex"],
	"scene.repair": ["op", "createMain"],
	"scene.set-current": ["op", "sceneId"],
	"project.update-settings": ["op", "updates"],
	"project.update-metadata": ["op", "updates"],
	"media.import": ["op", "media"],
	"media.remove": ["op", "mediaIds"],
	"scene.edit-timeline": ["op", "sceneId", "operations"],
};
const SETTINGS_FIELDS = [
	"frameRateNumerator",
	"frameRateDenominator",
	"width",
	"height",
	"background",
	"canvasSizeMode",
	"lastCustomCanvasSize",
	"originalCanvasSize",
	"extensions",
] as const;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasOnly(
	value: Record<string, unknown>,
	fields: readonly string[],
): boolean {
	return Object.keys(value).every((key) => fields.includes(key));
}

function nonemptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function positiveU32(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value > 0 &&
		value <= 4_294_967_295
	);
}

/** Portable UTC wire syntax and calendar validation, not scene timing policy. */
function utcTimestamp(value: unknown): value is string {
	if (
		typeof value !== "string" ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
	)
		return false;
	const parsed = Date.parse(value);
	if (!Number.isFinite(parsed)) return false;
	return (
		new Date(parsed).toISOString() ===
		(value.length === 20 ? `${value.slice(0, -1)}.000Z` : value)
	);
}

/** Reject runtime handles and non-JSON data before crossing native/Worker boundaries. */
function portableJson(
	value: unknown,
	ancestors = new WeakSet<object>(),
): boolean {
	if (value === null || typeof value === "boolean") return true;
	if (typeof value === "string") return !/^data:/i.test(value);
	if (typeof value === "number")
		return (
			Number.isFinite(value) &&
			(!Number.isInteger(value) || Number.isSafeInteger(value))
		);
	if (typeof value !== "object" || ancestors.has(value)) return false;
	if (
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) !== Object.prototype &&
		Object.getPrototypeOf(value) !== null
	)
		return false;
	if (Object.getOwnPropertySymbols(value).length !== 0) return false;
	ancestors.add(value);
	let valid: boolean;
	if (Array.isArray(value)) {
		valid = Object.keys(value).length === value.length;
		for (let index = 0; valid && index < value.length; index++) {
			valid =
				Object.hasOwn(value, index) && portableJson(value[index], ancestors);
		}
	} else {
		valid = Object.entries(value).every(
			([key, entry]) =>
				!/^(pixels|bitmap|rawPixels|pixelData|rgba|rgba8|bytes|buffer|nativeHandle|textureHandle)$/i.test(
					key,
				) && portableJson(entry, ancestors),
		);
	}
	ancestors.delete(value);
	return valid;
}

function settingsUpdates(value: unknown): boolean {
	if (
		!isObject(value) ||
		Object.keys(value).length === 0 ||
		!hasOnly(value, SETTINGS_FIELDS)
	)
		return false;
	for (const key of [
		"frameRateNumerator",
		"frameRateDenominator",
		"width",
		"height",
	]) {
		if (Object.hasOwn(value, key) && !positiveU32(value[key])) return false;
	}
	if (Object.hasOwn(value, "background") && !isObject(value.background))
		return false;
	if (
		Object.hasOwn(value, "canvasSizeMode") &&
		value.canvasSizeMode !== "preset" &&
		value.canvasSizeMode !== "custom"
	)
		return false;
	for (const key of ["lastCustomCanvasSize", "originalCanvasSize"]) {
		if (!Object.hasOwn(value, key)) continue;
		const canvas = value[key];
		if (
			canvas !== null &&
			(!isObject(canvas) ||
				!positiveU32(canvas.width) ||
				!positiveU32(canvas.height))
		)
			return false;
	}
	return !Object.hasOwn(value, "extensions") || isObject(value.extensions);
}

function metadataUpdates(value: unknown): boolean {
	if (
		!isObject(value) ||
		Object.keys(value).length === 0 ||
		!hasOnly(value, ["title", "updatedAtMs"])
	)
		return false;
	if (Object.hasOwn(value, "title") && typeof value.title !== "string")
		return false;
	return (
		!Object.hasOwn(value, "updatedAtMs") ||
		(typeof value.updatedAtMs === "number" &&
			Number.isSafeInteger(value.updatedAtMs) &&
			value.updatedAtMs >= 0)
	);
}

function insertedScene(value: unknown): boolean {
	if (
		!isObject(value) ||
		!nonemptyString(value.sceneId) ||
		value.ownerFeatureId !== "rimecut.timeline" ||
		value.payloadSchemaVersion !== 1 ||
		typeof value.payloadHash !== "string" ||
		!isObject(value.payload)
	)
		return false;
	const stored = value.payload;
	if (Object.hasOwn(stored, "scenePayload")) {
		if (
			stored.ownerFeatureId !== "rimecut.timeline" ||
			stored.payloadSchemaVersion !== 1 ||
			!isObject(stored.scenePayload)
		)
			return false;
		return stored.scenePayload.id === value.sceneId;
	}
	return stored.id === value.sceneId;
}

function mediaRef(value: unknown): value is ProjectMediaRef {
	return (
		isObject(value) &&
		nonemptyString(value.mediaId) &&
		positiveU32(value.descriptorVersion) &&
		isObject(value.metadata) &&
		portableJson(value)
	);
}

function timelineOperations(value: unknown, sceneId: string): boolean {
	if (
		!Array.isArray(value) ||
		value.length === 0 ||
		value.length > MAX_OPERATIONS
	)
		return false;
	return value.every((operation) => {
		if (
			!isObject(operation) ||
			!hasOnly(operation, ["kind", "payload"]) ||
			!isObject(operation.payload) ||
			typeof operation.kind !== "string"
		)
			return false;
		if (
			operation.kind === "timeline.batch" ||
			Object.hasOwn(operation, "commandId") ||
			Object.hasOwn(operation, "expectedRevision") ||
			Object.hasOwn(operation, "sceneId")
		)
			return false;
		return (
			parseTimelineEditCommand({
				kind: operation.kind,
				commandId: "transaction-timeline-operation",
				expectedRevision: 0,
				sceneId,
				payload: operation.payload,
			}) !== null
		);
	});
}

function validOperation(value: unknown, allowV2 = true): boolean {
	if (
		!isObject(value) ||
		typeof value.op !== "string" ||
		!Object.hasOwn(OPERATION_FIELDS, value.op)
	)
		return false;
	if (
		!allowV2 &&
		(value.op === "media.import" ||
			value.op === "media.remove" ||
			value.op === "scene.edit-timeline")
	)
		return false;
	const fields = OPERATION_FIELDS[value.op];
	if (!fields || !hasOnly(value, fields)) return false;
	switch (value.op) {
		case "scene.create":
			return (
				nonemptyString(value.sceneId) &&
				nonemptyString(value.mainTrackId) &&
				typeof value.name === "string" &&
				typeof value.isMain === "boolean" &&
				utcTimestamp(value.createdAt) &&
				utcTimestamp(value.updatedAt)
			);
		case "scene.replace-content":
		case "scene.insert":
			return insertedScene(value.scene);
		case "scene.rename":
			return (
				nonemptyString(value.sceneId) &&
				typeof value.name === "string" &&
				utcTimestamp(value.updatedAt)
			);
		case "scene.remove":
			return (
				Array.isArray(value.sceneIds) &&
				value.sceneIds.length > 0 &&
				value.sceneIds.length <= MAX_OPERATIONS &&
				value.sceneIds.every(nonemptyString) &&
				new Set(value.sceneIds).size === value.sceneIds.length
			);
		case "scene.reorder":
			return (
				typeof value.fromIndex === "number" &&
				Number.isSafeInteger(value.fromIndex) &&
				typeof value.toIndex === "number" &&
				Number.isSafeInteger(value.toIndex)
			);
		case "scene.repair": {
			if (!Object.hasOwn(value, "createMain")) return true;
			const main = value.createMain;
			return (
				isObject(main) &&
				hasOnly(main, ["sceneId", "mainTrackId", "createdAt", "updatedAt"]) &&
				nonemptyString(main.sceneId) &&
				nonemptyString(main.mainTrackId) &&
				utcTimestamp(main.createdAt) &&
				utcTimestamp(main.updatedAt)
			);
		}
		case "scene.set-current":
			return nonemptyString(value.sceneId);
		case "project.update-settings":
			return settingsUpdates(value.updates);
		case "project.update-metadata":
			return metadataUpdates(value.updates);
		case "media.import":
			return mediaRef(value.media);
		case "media.remove":
			return (
				Array.isArray(value.mediaIds) &&
				value.mediaIds.length > 0 &&
				value.mediaIds.length <= MAX_OPERATIONS &&
				value.mediaIds.every(nonemptyString) &&
				new Set(value.mediaIds).size === value.mediaIds.length
			);
		case "scene.edit-timeline":
			return (
				nonemptyString(value.sceneId) &&
				timelineOperations(value.operations, value.sceneId)
			);
		default:
			return false;
	}
}
/** Strict wire validation only; native execution owns all project/scene business rules. */
export function parseProjectTransactionPayload(
	value: unknown,
): ProjectTransactionPayload | null {
	try {
		if (
			!isObject(value) ||
			!hasOnly(value, ["payloadVersion", "history", "operations"])
		)
			return null;
		const version = value.payloadVersion;
		if (version !== 1 && version !== PROJECT_TRANSACTION_PAYLOAD_VERSION)
			return null;
		if (value.history !== "record" && value.history !== "none") return null;
		if (
			!Array.isArray(value.operations) ||
			value.operations.length === 0 ||
			value.operations.length > MAX_OPERATIONS
		)
			return null;
		if (!portableJson(value)) return null;
		const allowV2 = version === PROJECT_TRANSACTION_PAYLOAD_VERSION;
		if (
			!value.operations.every((operation) => validOperation(operation, allowV2))
		)
			return null;
		return value as unknown as ProjectTransactionPayload;
	} catch {
		// Untrusted host objects (including throwing accessors/proxies) are not wire data.
		return null;
	}
}
