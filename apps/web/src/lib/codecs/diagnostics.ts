import type { CodecRouterDiagnostics } from "@rimecut/api";

export interface CodecDiagnosticsReport {
	readonly capturedAt: string;
	readonly diagnostics: CodecRouterDiagnostics;
}

export const canPersistCodecDiagnostics = false;

export function persistCodecDiagnostics(
	_report: CodecDiagnosticsReport,
): Promise<string> {
	return Promise.reject(
		new Error("Persistent codec diagnostics are only available in native apps"),
	);
}
