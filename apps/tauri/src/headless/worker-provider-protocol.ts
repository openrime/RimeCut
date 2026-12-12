import type { EngineError } from "@rimecut/api/headless";
import type { ProviderDefinitionDescriptor } from "@rimecut/api/headless/host";

/** Native Session catalog lifecycle request; never contains implementation handles. */
export interface WorkerProviderRequest {
	readonly requestId: string;
	readonly sessionId: string;
	readonly leaseId: string;
	readonly descriptor: ProviderDefinitionDescriptor;
	readonly operation:
		| "acquire"
		| "activate"
		| "drain"
		| "deactivate"
		| "dispose";
}
export interface WorkerProviderCompletion {
	readonly sessionId: string;
	readonly requestId: string;
	readonly error?: EngineError;
	readonly cancelled?: boolean;
}
export type WorkerProviderMessage =
	| {
			readonly kind: "worker-provider-dispose";
			readonly sessionId: string;
			readonly requestId: string;
	  }
	| {
			readonly kind: "worker-provider";
			readonly request: WorkerProviderRequest;
	  };
