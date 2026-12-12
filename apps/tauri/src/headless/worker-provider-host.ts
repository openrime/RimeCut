import type {
	ProviderDefinitionDescriptor,
	ProviderLease,
	RuntimeProviderFactory,
} from "@rimecut/api/headless/host";
import type { EngineError } from "@rimecut/api/headless";
import type {
	WorkerProviderCompletion,
	WorkerProviderRequest,
} from "./worker-provider-protocol";

type Slot = {
	lease: ProviderLease;
	state: "candidate" | "active" | "disposed";
	disposing?: Promise<void>;
};
type SessionState = {
	bindings: Map<string, ProviderLease>;
	slots: Map<string, Slot>;
	tail: Promise<void>;
	closing: boolean;
};
type Completion = Omit<WorkerProviderCompletion, "error"> & {
	readonly error?: EngineError;
};

function errorValue(error: unknown): EngineError {
	if (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		"message" in error
	) {
		const value = error as {
			code: EngineError["code"];
			message: string;
			detail?: EngineError["detail"];
		};
		return {
			code: value.code,
			message: value.message,
			...(value.detail === undefined ? {} : { detail: value.detail }),
		};
	}
	return {
		code: "host-transport-error",
		message: error instanceof Error ? error.message : String(error),
	};
}
function sameJson(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (Array.isArray(left) || Array.isArray(right))
		return (
			Array.isArray(left) &&
			Array.isArray(right) &&
			left.length === right.length &&
			left.every((value, i) => sameJson(value, right[i]))
		);
	if (
		typeof left !== "object" ||
		left === null ||
		typeof right !== "object" ||
		right === null
	)
		return false;
	const a = Object.keys(left as object).sort(),
		b = Object.keys(right as object).sort();
	return (
		a.length === b.length &&
		a.every(
			(key, i) =>
				key === b[i] &&
				sameJson(
					(left as Record<string, unknown>)[key],
					(right as Record<string, unknown>)[key],
				),
		)
	);
}
function descriptorEqual(
	a: ProviderDefinitionDescriptor,
	b: ProviderDefinitionDescriptor,
): boolean {
	return sameJson(a, b);
}

/** Worker-side owner of actual factory leases; Rust remains the selector.
 * The relay binds the Map returned by openSession to its real HeadlessSession.
 * Lifecycle requests must be dispatched independently of outer session calls.
 */
export function createWorkerProviderHost(
	factories: readonly RuntimeProviderFactory[],
	platform: Parameters<RuntimeProviderFactory["acquire"]>[0]["platform"],
) {
	const byId = new Map<string, RuntimeProviderFactory>();
	for (const factory of factories) {
		const key = `${factory.descriptor.capability}\0${factory.descriptor.providerId}`;
		if (byId.has(key))
			throw new Error(`duplicate Worker provider factory: ${key}`);
		if (factory.descriptor.platforms.includes(platform)) byId.set(key, factory);
	}
	const sessions = new Map<string, SessionState>();
	let closed = false;
	const descriptors = [...byId.values()].map((factory) => factory.descriptor);
	const enqueue = <T>(
		state: SessionState,
		operation: () => Promise<T>,
	): Promise<T> => {
		const result = state.tail.then(operation);
		state.tail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	};
	const release = (slot: Slot): Promise<void> => {
		if (slot.disposing) return slot.disposing;
		slot.state = "disposed";
		slot.disposing = Promise.resolve().then(() => slot.lease.dispose());
		return slot.disposing;
	};
	const disposeState = async (state: SessionState): Promise<void> => {
		state.closing = true;
		await state.tail;
		state.bindings.clear();
		const outcomes = await Promise.allSettled(
			[...state.slots.values()]
				.filter((slot) => slot.state !== "disposed")
				.map(release),
		);
		state.slots.clear();
		const errors = outcomes
			.filter(
				(item): item is PromiseRejectedResult => item.status === "rejected",
			)
			.map((item) => item.reason);
		if (errors.length)
			throw new AggregateError(errors, "Worker provider lease cleanup failed");
	};
	return {
		descriptors: descriptors as readonly ProviderDefinitionDescriptor[],
		openSession(sessionId: string): Map<string, ProviderLease> {
			const existing = sessions.get(sessionId);
			if (existing) return existing.bindings;
			if (closed || !sessionId)
				throw new Error(
					`invalid or duplicate Worker provider session: ${sessionId}`,
				);
			const bindings = new Map<string, ProviderLease>();
			const state: SessionState = {
				bindings,
				slots: new Map(),
				tail: Promise.resolve(),
				closing: false,
			};
			sessions.set(sessionId, state);
			return bindings;
		},
		async handle(
			request: WorkerProviderRequest,
			bootstrap = false,
		): Promise<Completion> {
			const { requestId, sessionId, leaseId, descriptor, operation } = request;
			if (
				!sessions.has(sessionId) &&
				bootstrap &&
				operation === "acquire" &&
				!closed
			) {
				this.openSession(sessionId);
			}
			const state = sessions.get(sessionId);
			try {
				if (!requestId || !leaseId || !state || state.closing || closed)
					throw {
						code: "session-disposed",
						message: "Worker provider session is not active",
					};
				const factory = byId.get(
					`${descriptor?.capability}\0${descriptor?.providerId}`,
				);
				if (!factory || !descriptorEqual(factory.descriptor, descriptor))
					throw {
						code: "host-message-invalid",
						message: "Worker provider descriptor is not registered",
						detail: {
							providerId: descriptor?.providerId,
							capability: descriptor?.capability,
							cause: factory
								? `registered platforms: ${factory.descriptor.platforms.join(",")}; requested platforms: ${descriptor.platforms.join(",")}`
								: "factory unavailable on this platform",
						},
					};
				await enqueue(state, async () => {
					const slot = state.slots.get(leaseId);
					if (operation === "acquire") {
						if (slot)
							throw {
								code: "host-message-invalid",
								message: "Worker provider lease id already exists",
							};
						const lease = await factory.acquire({ sessionId, platform });
						if (!descriptorEqual(lease.descriptor, descriptor)) {
							await lease.dispose();
							throw {
								code: "host-message-invalid",
								message:
									"Worker provider factory returned an unexpected descriptor",
							};
						}
						state.slots.set(leaseId, { lease, state: "candidate" });
						return;
					}
					if (slot && !descriptorEqual(slot.lease.descriptor, descriptor))
						throw {
							code: "host-message-invalid",
							message: "Worker provider lease descriptor mismatch",
						};
					if (slot?.state === "disposed" && operation === "dispose") return;
					if (!slot || slot.state === "disposed")
						throw {
							code: "host-message-invalid",
							message: "Worker provider lease is unavailable",
						};
					switch (operation) {
						case "activate":
							await slot.lease.activate();
							slot.state = "active";
							state.bindings.set(descriptor.capability, slot.lease);
							break;
						case "drain":
							await slot.lease.drain();
							break;
						case "deactivate":
							await slot.lease.deactivate();
							slot.state = "candidate";
							if (state.bindings.get(descriptor.capability) === slot.lease)
								state.bindings.delete(descriptor.capability);
							break;
						case "dispose":
							if (state.bindings.get(descriptor.capability) === slot.lease)
								state.bindings.delete(descriptor.capability);
							await release(slot);
							break;
						default:
							throw {
								code: "host-message-invalid",
								message: "Unknown Worker provider operation",
							};
					}
				});
				return { sessionId, requestId };
			} catch (error) {
				return { sessionId, requestId, error: errorValue(error) };
			}
		},
		async disposeSession(sessionId: string): Promise<void> {
			const state = sessions.get(sessionId);
			if (!state) return;
			sessions.delete(sessionId);
			await disposeState(state);
		},
		async close(): Promise<void> {
			if (closed) return;
			closed = true;
			const outcomes = await Promise.allSettled(
				[...sessions.values()].map(disposeState),
			);
			sessions.clear();
			const errors = outcomes
				.filter(
					(item): item is PromiseRejectedResult => item.status === "rejected",
				)
				.map((item) => item.reason);
			if (errors.length)
				throw new AggregateError(errors, "Worker provider host cleanup failed");
		},
	};
}
