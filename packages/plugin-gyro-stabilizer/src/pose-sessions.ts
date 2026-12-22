import type {
	GyroFilterProvider,
	GyroFusionProvider,
	GyroPoseSession,
} from "@rimecut/gyro-contract";
import {
	setActiveGyroMethodCatalog,
	setActiveGyroProviders,
} from "./method-catalog";
import { getGyroCapabilities } from "./runtime-services";
import { releaseSourcePoseSamples } from "./source-pose-samples";

export interface GyroProviderPair {
	readonly fusion: GyroFusionProvider;
	readonly filter: GyroFilterProvider;
}

interface GyroSessionRecord {
	readonly session: GyroPoseSession;
	readonly providers: GyroProviderPair;
}

const poseSessions = new Map<string, GyroSessionRecord>();
let sessionLifecycleListeners: Set<(assetId?: string) => void> | undefined;

export function onGyroSessionReset(
	listener: (assetId?: string) => void,
): () => void {
	sessionLifecycleListeners ??= new Set();
	sessionLifecycleListeners.add(listener);
	return () => sessionLifecycleListeners?.delete(listener);
}

function notifyGyroSessionReset(assetId?: string): void {
	if (!sessionLifecycleListeners) return;
	for (const listener of sessionLifecycleListeners) {
		listener(assetId);
	}
}

let injected: GyroProviderPair | null = null;

/**
 * Inject providers for hosts without a plugin loader (Worker). The main
 * thread must NOT call this: it resolves through plugin host capabilities.
 *
 * The injected providers also drive method selection: activating their
 * catalogs here keeps `buildParams` (fusion/smoothing defaults) identical to
 * the main thread, whose loader activates the same catalogs through the
 * feature's `init`. Without this, a Worker realm would fall back to the
 * public startup catalog and could resolve a different default fusion
 * method, producing divergent stabilization between the Worker's Direct
 * preview and the main thread's Adaptive preview (same source frame, two
 * integration bases ~tens of degrees apart).
 */
export function setGyroSessionProviders(
	providers: GyroProviderPair | null,
): void {
	releaseSourcePoseSamples();
	if (providers) assertAtomicProviderPair(providers);
	injected = providers;
	if (providers) {
		setActiveGyroProviders(providers.fusion, providers.filter);
	} else {
		setActiveGyroMethodCatalog(null);
	}
}

export function getGyroPoseSession(
	assetId: string,
): GyroPoseSession | undefined {
	return poseSessions.get(assetId)?.session;
}

export function getGyroSessionProviders(
	assetId: string,
): GyroProviderPair | undefined {
	return poseSessions.get(assetId)?.providers;
}

export function setGyroPoseSession(
	assetId: string,
	session: GyroPoseSession,
	providers: GyroProviderPair = resolveGyroProviders(),
): void {
	assertAtomicProviderPair(providers);
	notifyGyroSessionReset(assetId);
	poseSessions.set(assetId, { session, providers });
}

export function resolveGyroProviders(): GyroProviderPair {
	if (injected) return injected;
	const capabilities = getGyroCapabilities();
	const fusion = capabilities.get("compute.gyro.fusion/v1") as
		| GyroFusionProvider
		| undefined;
	const filter = capabilities.get("compute.gyro.filter/v1") as
		| GyroFilterProvider
		| undefined;
	if (!fusion || !filter) {
		throw new Error("gyro-stabilizer: gyro providers are not registered");
	}
	const providers = { fusion, filter };
	assertAtomicProviderPair(providers);
	// The resolver can flip to another vendor's pair after init (project
	// provider locks, runtime re-resolution). The active catalog defines
	// buildParams defaults, so it must follow the pair atomically — a stale
	// premium default method would hit the next pair's unsupportedMethods.
	setActiveGyroProviders(fusion, filter);
	return providers;
}

export function resolveFusionProvider(): GyroFusionProvider {
	return resolveGyroProviders().fusion;
}

export function resolveFilterProvider(): GyroFilterProvider {
	return resolveGyroProviders().filter;
}

function assertAtomicProviderPair(providers: GyroProviderPair): void {
	if (providers.fusion.methodCatalog !== providers.filter.methodCatalog) {
		throw new Error(
			"gyro-stabilizer: fusion and filter must come from one atomic provider pair",
		);
	}
}

let pendingSessions:
	| Map<string, { providers: GyroProviderPair; ready: Promise<void> }>
	| undefined;

function getPendingSessions() {
	pendingSessions ??= new Map();
	return pendingSessions;
}

export function prepareGyroPoseSession(
	assetId: string,
	providers: GyroProviderPair,
	create: () => Promise<GyroPoseSession>,
	onPublished?: (session: GyroPoseSession) => void,
): Promise<void> {
	const pendingMap = getPendingSessions();
	const current = poseSessions.get(assetId);
	if (
		current?.providers.fusion === providers.fusion &&
		current.providers.filter === providers.filter
	)
		return Promise.resolve();
	const pending = pendingMap.get(assetId);
	if (
		pending?.providers.fusion === providers.fusion &&
		pending.providers.filter === providers.filter
	)
		return pending.ready;
	if (current || pending) releaseGyroSession(assetId);
	const ready = Promise.resolve()
		.then(create)
		.then((session) => {
			if (pendingMap.get(assetId)?.ready === ready) {
				setGyroPoseSession(assetId, session, providers);
				onPublished?.(session);
			} else {
				providers.fusion.release(session);
			}
		})
		.finally(() => {
			if (pendingMap.get(assetId)?.ready === ready) pendingMap.delete(assetId);
		});
	pendingMap.set(assetId, { providers, ready });
	return ready;
}

export function releaseGyroSession(assetId: string): void {
	pendingSessions?.delete(assetId);
	releaseSourcePoseSamples(assetId);
	notifyGyroSessionReset(assetId);
	const record = poseSessions.get(assetId);
	if (!record) return;
	poseSessions.delete(assetId);
	record.providers.fusion.release(record.session);
}

export function releaseAllGyroSessions(): void {
	pendingSessions?.clear();
	releaseSourcePoseSamples();
	notifyGyroSessionReset();
	for (const assetId of [...poseSessions.keys()]) {
		releaseGyroSession(assetId);
	}
}
