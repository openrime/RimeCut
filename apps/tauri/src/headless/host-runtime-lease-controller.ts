import type {
	CodecBackendActivationContext,
	CodecBackendExtension,
	CodecVideoCacheService,
} from "@rimecut/api";
import type { WorkerProviderRequest } from "./worker-provider-protocol";

const CODEC_CAPABILITY_ID = "runtime.media.codec/v1";
const GPU_CAPABILITY_ID = "runtime.gpu.device/v1";

interface LeaseRecord {
	readonly sessionId: string;
	readonly capability: string;
	readonly providerId: string;
	readonly leaseId: string;
	readonly leaseGeneration: number;
}

export interface HostRuntimeLeaseControllerDeps {
	readonly isExportActive: () => boolean;
	readonly getDecodeEpoch: () => number;
	readonly resolveBackend: (
		request: WorkerProviderRequest,
	) => CodecBackendExtension | undefined;
	readonly drainNativePreview: (
		videoCache: CodecVideoCacheService | null,
	) => Promise<void>;
	readonly suspendWebPreview: (
		videoCache: CodecVideoCacheService | undefined,
	) => Promise<void>;
}

export interface HostRuntimeLeaseController {
	handleLifecycle(request: WorkerProviderRequest): Promise<boolean>;
	onCompletion(request: WorkerProviderRequest, error: unknown): void;
	releaseSession(sessionId: string): Promise<void>;
}

export function createHostRuntimeLeaseController(
	deps: HostRuntimeLeaseControllerDeps,
): HostRuntimeLeaseController {
	let runtimeOwner: string | null = null;
	let nextLeaseGeneration = 0;
	const reservations = new Map<string, LeaseRecord>();
	const activeLeases = new Map<string, LeaseRecord>();

	const clearOwnerIfIdle = (sessionId: string): void => {
		if (
			runtimeOwner === sessionId &&
			reservations.size === 0 &&
			activeLeases.size === 0
		) {
			runtimeOwner = null;
		}
	};

	const contextFor = (record: LeaseRecord): CodecBackendActivationContext => ({
		operation: "decode",
		epoch: deps.getDecodeEpoch(),
		sessionId: record.sessionId,
		leaseId: record.leaseId,
		leaseGeneration: record.leaseGeneration,
	});

	const handleLifecycle = async (
		request: WorkerProviderRequest,
	): Promise<boolean> => {
		const capability = request.descriptor.capability;
		if (
			capability !== CODEC_CAPABILITY_ID &&
			capability !== GPU_CAPABILITY_ID
		) {
			return false;
		}

		if (request.operation === "acquire") {
			if (runtimeOwner !== null && runtimeOwner !== request.sessionId) {
				throw new Error("native runtime belongs to another session");
			}
			if (deps.isExportActive()) {
				throw new Error(
					"cannot switch runtime providers while an export owns the GPU session",
				);
			}
			runtimeOwner = request.sessionId;
			reservations.set(request.leaseId, {
				sessionId: request.sessionId,
				capability,
				providerId: request.descriptor.providerId,
				leaseId: request.leaseId,
				leaseGeneration: ++nextLeaseGeneration,
			});
			return false;
		}

		const backend = deps.resolveBackend(request);
		const record = reservations.get(request.leaseId) ??
			(activeLeases.get(capability)?.leaseId === request.leaseId
				? activeLeases.get(capability)
				: undefined) ?? {
				sessionId: request.sessionId,
				capability,
				providerId: request.descriptor.providerId,
				leaseId: request.leaseId,
				leaseGeneration: ++nextLeaseGeneration,
			};

		if (request.operation === "activate") {
			if (runtimeOwner !== null && runtimeOwner !== request.sessionId) {
				throw new Error("native runtime belongs to another session");
			}
			const context = contextFor(record);
			if (capability === CODEC_CAPABILITY_ID) {
				if (!backend) {
					throw new Error("requested codec backend is not registered");
				}
				// Activate BEFORE publishing into `activeLeases` so a throwing
				// candidate never overwrites ownership of the live prior lease.
				await backend.activate?.(context);
			}
			runtimeOwner = request.sessionId;
			activeLeases.set(capability, record);
			return false;
		}

		if (request.operation === "dispose") {
			reservations.delete(request.leaseId);
		}

		const active = activeLeases.get(capability);
		if (active && active.leaseId === request.leaseId) {
			if (request.operation === "drain" && capability === CODEC_CAPABILITY_ID) {
				if (backend?.binding === "native") {
					await deps.drainNativePreview(backend.services?.videoCache ?? null);
				} else {
					await deps.suspendWebPreview(backend?.services?.videoCache);
				}
			}
			if (
				request.operation === "deactivate" ||
				request.operation === "dispose"
			) {
				if (capability === CODEC_CAPABILITY_ID) {
					await backend?.deactivate?.(contextFor(active));
				}
				if (activeLeases.get(capability)?.leaseId === request.leaseId) {
					activeLeases.delete(capability);
				}
			}
		}

		if (request.operation === "dispose") {
			clearOwnerIfIdle(request.sessionId);
		}
		return false;
	};

	const onCompletion = (
		request: WorkerProviderRequest,
		error: unknown,
	): void => {
		if (!error || request.operation !== "acquire") return;
		reservations.delete(request.leaseId);
		clearOwnerIfIdle(request.sessionId);
	};

	const releaseSession = async (sessionId: string): Promise<void> => {
		for (const [leaseId, record] of [...reservations]) {
			if (record.sessionId === sessionId) {
				reservations.delete(leaseId);
			}
		}
		for (const [capability, record] of [...activeLeases]) {
			if (record.sessionId !== sessionId) continue;
			activeLeases.delete(capability);
		}
		clearOwnerIfIdle(sessionId);
	};

	return {
		handleLifecycle,
		onCompletion,
		releaseSession,
	};
}
