import type { CodecDiagnosticsReport } from "../../../web/src/lib/codecs/diagnostics";
import { invokeCommand } from "../tauri/commands";

export const canPersistCodecDiagnostics = true;

export function persistCodecDiagnostics(
	report: CodecDiagnosticsReport,
): Promise<string> {
	return invokeCommand<string>("persist_codec_diagnostics", { report });
}

export type { CodecDiagnosticsReport };
