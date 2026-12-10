export type RenderErrorCode =
	| "missing-texture"
	| "effects-failed"
	| "transition-failed"
	| "gpu-failed"
	| "plugin-shader-failed"
	| "program-resource-failed"
	| "frame-preparation-failed"
	| "nested-globe-not-allowed"
	| "invalid-motion-gauge"
	| "embedded-helmet-mesh-unavailable"
	| "runtime-unavailable"
	| "publication-failed"
	| "readback-transport-failed"
	| "task-failed"
	| "unknown";

export interface RenderErrorContext {
	code: RenderErrorCode;
	message: string;
	retryable: false;
	textureId?: string;
	epoch?: number;
	requestId?: string;
	operation?: string;
}

/** Keeps Error/string-only consumers readable while exposing stable fields. */
export class RenderFailure extends Error implements RenderErrorContext {
	readonly code: RenderErrorCode;
	readonly retryable = false;
	readonly textureId?: string;
	readonly epoch?: number;
	readonly requestId?: string;
	readonly operation?: string;

	constructor(value: unknown, options?: ErrorOptions) {
		const context = normalizeRenderError(value);
		super(context.message, options);
		this.name = "RenderFailure";
		this.code = context.code;
		this.textureId = context.textureId;
		this.epoch = context.epoch;
		this.requestId = context.requestId;
		this.operation = context.operation;
	}
}

const KNOWN_CODES = new Set<RenderErrorCode>([
	"missing-texture",
	"effects-failed",
	"transition-failed",
	"gpu-failed",
	"plugin-shader-failed",
	"program-resource-failed",
	"frame-preparation-failed",
	"nested-globe-not-allowed",
	"invalid-motion-gauge",
	"embedded-helmet-mesh-unavailable",
	"runtime-unavailable",
	"publication-failed",
	"readback-transport-failed",
	"task-failed",
]);

function boundedString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= 256
		? value
		: undefined;
}

export function normalizeRenderError(value: unknown): RenderErrorContext {
	const record =
		typeof value === "object" && value !== null
			? (value as Record<string, unknown>)
			: null;
	const rawCode = record?.code;
	const code =
		typeof rawCode === "string" && KNOWN_CODES.has(rawCode as RenderErrorCode)
			? (rawCode as RenderErrorCode)
			: "unknown";
	const message =
		boundedString(record?.message) ??
		boundedString(value) ??
		"Unknown render error";
	const epoch = record?.epoch;
	const requestId = boundedString(record?.requestId);
	const textureId = boundedString(record?.textureId);
	const operation = boundedString(record?.operation);
	return {
		code,
		message,
		retryable: false,
		...(textureId ? { textureId } : {}),
		...(typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0
			? { epoch }
			: {}),
		...(requestId ? { requestId } : {}),
		...(operation ? { operation } : {}),
	};
}
