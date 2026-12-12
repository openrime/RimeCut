/**
 * Error union surfaced by every headless session, engine and
 * provider (docs/rimecut-refactor.md §14.3.1, §14.3.6 "失败隔离").
 *
 * The union is closed by design: every host adapter narrows failure
 * causes into one of these codes so higher-level code (UI toast,
 * CLI exit code, retry logic) can reason without pattern-matching
 * on stringified messages. New codes bump `HEADLESS_API_VERSION`
 * because consumers switch on them exhaustively.
 */

export const ENGINE_ERROR_CODES = [
	"session-invalid",
	"session-disposed",
	"session-busy",
	"session-cancelled",
	"project-schema-outdated",
	"project-schema-invalid",
	"project-revision-stale",
	"project-command-rejected",
	"edit-command-unsupported",
	"provider-not-found",
	"provider-unavailable",
	"provider-init-failed",
	"provider-runtime-error",
	"provider-disposed",
	"media-source-unreadable",
	"media-source-format-unsupported",
	"media-source-permission-denied",
	"render-cancelled",
	"render-timed-out",
	"render-failed",
	"export-cancelled",
	"export-failed",
	"host-unsupported",
	"host-message-invalid",
	"host-transport-error",
] as const;

export type EngineErrorCode = (typeof ENGINE_ERROR_CODES)[number];

/**
 * Structured error surfaced by every headless call. `code` is
 * exhaustively switchable; `message` is human-readable and MAY
 * change across releases; `detail` carries opaque JSON-shaped
 * context that survives structuredClone (`Error` instances do not,
 * so implementations must reduce them to strings before setting).
 */
export interface EngineError {
	readonly code: EngineErrorCode;
	readonly message: string;
	readonly detail?: EngineErrorDetail;
}

/**
 * Additional structured context attached to an `EngineError`. Keys
 * are camelCase and MUST be JSON-serialisable; hosts that need to
 * ship binary data attach it as a Base64 string, never as a
 * `Uint8Array` or `ArrayBuffer` (those don't round-trip cleanly
 * through every transport we support).
 */
export interface EngineErrorDetail {
	readonly sessionId?: string;
	readonly projectId?: string;
	readonly capability?: string;
	readonly providerId?: string;
	readonly cause?: string;
	readonly retryable?: boolean;
	readonly [key: string]:
		| string
		| number
		| boolean
		| null
		| undefined
		| readonly (string | number | boolean | null)[];
}

export function isEngineErrorCode(value: unknown): value is EngineErrorCode {
	return (
		typeof value === "string" &&
		ENGINE_ERROR_CODES.some((code) => code === (value as EngineErrorCode))
	);
}
