import type { MediaTelemetry } from "./types";

export interface TelemetryWorkerRequest {
	type: "parse";
	id: number;
	file: File;
}

export interface TelemetryWorkerResponse {
	type: "result" | "error";
	id: number;
	data?: MediaTelemetry;
	message?: string;
}
