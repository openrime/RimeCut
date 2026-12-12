/**
 * `@rimecut/provider-gyro` — official gyro fusion + filter provider for
 * the `compute.gyro.fusion/v1` and `compute.gyro.filter/v1` capabilities
 * (docs/rimecut-refactor.md §5.1, §6.3, §14.1.4).
 *
 * The wasm engine lives in `@rimecut/gyro-engine-wasm`; this provider
 * only imports through that seam. `@rimecut/plugin-gyro-stabilizer`
 * re-exports the two `CapabilityProvider` values from here so its
 * `getProviders()` continues to satisfy the manifest `provides` entries
 * without shipping the algorithm inside the framework crate.
 *
 * Wave 3 Stream A: the provider owns pose state in session-scoped
 * `GyroPoseSession` handles; no process-global engine map is consulted
 * (docs/plans/2026-09-11-wave3-production-authority-cutover.md Task 2).
 */
import type { CapabilityProvider, RimeCutFeatureModule } from "@rimecut/api";
import type { RuntimeProviderFactory } from "@rimecut/api/headless/host";
import type {
	GyroCorrectionOptions,
	GyroCorrectionQuaternion,
	GyroFilterOptions,
	GyroFilterProvider,
	GyroFusionOptions,
	GyroFusionProvider,
	GyroPoseSession,
	GyroRollingShutterOptions,
	GyroStabilizerRuntimeParams,
} from "@rimecut/gyro-contract";
import {
	GYROFLOW_SOURCE_FRAME,
	createStabilizerSession,
	disposeStabilizerSession,
	sessionGetCorrection,
	sessionGetSourceOrientation,
	sessionGetFrameTransform,
	sessionGetRollingShutterCorrections,
	sessionGetTimeOriginUs,
	sessionReintegrate,
	sessionSmooth,
	sessionUpdateParams,
	type StabilizerSessionPayload,
} from "@rimecut/gyro-engine-wasm";
import type { GyroMetadata } from "@rimecut/gyro-engine-wasm";

import { PUBLIC_GYRO_METHOD_CATALOG } from "@rimecut/gyro-contract";

export const GYRO_PROVIDER_ID = "org.rimecut.gyro";

export { PUBLIC_GYRO_METHOD_CATALOG } from "@rimecut/gyro-contract";

const FUSION_METHODS = PUBLIC_GYRO_METHOD_CATALOG.fusion.map(
	(method) => method.wasmMethod,
);
const FILTER_METHODS = PUBLIC_GYRO_METHOD_CATALOG.smoothing.map(
	(method) => method.wasmMethod,
);

function sessionPayload(session: GyroPoseSession): StabilizerSessionPayload {
	const payload = session.payload as StabilizerSessionPayload | null;
	if (!payload) {
		throw new Error(
			`[${GYRO_PROVIDER_ID}] session ${session.id} has no provider payload; it was released or created by another provider`,
		);
	}
	return payload;
}

export const gyroFusionProvider: GyroFusionProvider = {
	methodCatalog: PUBLIC_GYRO_METHOD_CATALOG,
	supportedMethods: FUSION_METHODS,
	supportsWorkerPreview: () => true,
	async integrate(input, options: GyroFusionOptions): Promise<GyroPoseSession> {
		if (!FUSION_METHODS.includes(options.method)) {
			throw new Error(
				`[${GYRO_PROVIDER_ID}] unsupported fusion method ${options.method}`,
			);
		}
		// sourceInfo is opaque per contract; the built-in provider expects the
		// local GyroMetadata shape. Mismatch surfaces as a wasm-side error
		// inside createStabilizerSession, not silent success.
		const metadata = input.sourceInfo as unknown as GyroMetadata;
		if (
			!metadata.hasImu &&
			!metadata.hasQuaternions &&
			!metadata.hasCurrentOrientations
		) {
			throw new Error(
				`[${GYRO_PROVIDER_ID}] asset ${input.assetId} has no IMU or quaternion data`,
			);
		}
		const payload = await createStabilizerSession(
			input.assetId,
			metadata,
			options.method,
			options.gravityAssist,
		);
		return {
			id: `${input.assetId}:${options.method}:${options.gravityAssist}`,
			assetId: input.assetId,
			sourceFrame:
				metadata.hasQuaternions || metadata.hasCurrentOrientations
					? undefined
					: GYROFLOW_SOURCE_FRAME,
			payload,
		};
	},
	reintegrate(session, options: GyroFusionOptions) {
		if (!FUSION_METHODS.includes(options.method)) {
			throw new Error(
				`[${GYRO_PROVIDER_ID}] unsupported fusion method ${options.method}`,
			);
		}
		sessionReintegrate(
			sessionPayload(session),
			options.method,
			options.gravityAssist,
		);
	},
	getCorrection(
		session,
		timestampUs: number,
		options: GyroCorrectionOptions,
	): GyroCorrectionQuaternion | undefined {
		return sessionGetCorrection(sessionPayload(session), timestampUs, options);
	},
	getSourceOrientation(session, timestampUs, options) {
		return sessionGetSourceOrientation(
			sessionPayload(session),
			timestampUs,
			options,
		);
	},
	getRollingShutterCorrections(
		session,
		timestampUs: number,
		options: GyroRollingShutterOptions,
	) {
		return sessionGetRollingShutterCorrections(
			sessionPayload(session),
			timestampUs,
			options,
		);
	},
	getFrameTransform(session, timestampUs: number) {
		return sessionGetFrameTransform(sessionPayload(session), timestampUs);
	},
	updateParams(
		session,
		params: GyroStabilizerRuntimeParams,
		panoramic: boolean,
	) {
		sessionUpdateParams(sessionPayload(session), params, panoramic);
	},
	getTimeOriginUs(session) {
		return sessionGetTimeOriginUs(sessionPayload(session));
	},
	release(session) {
		const payload = session.payload as StabilizerSessionPayload | null;
		if (payload) {
			disposeStabilizerSession(payload);
			// Mark the handle dead so a later use fails loudly instead of
			// touching freed WASM memory.
			(session as { payload: unknown }).payload = null;
		}
	},
};

export const gyroFilterProvider: GyroFilterProvider = {
	methodCatalog: PUBLIC_GYRO_METHOD_CATALOG,
	supportedMethods: FILTER_METHODS,
	async smooth(session, options: GyroFilterOptions) {
		if (!FILTER_METHODS.includes(options.method)) {
			throw new Error(
				`[${GYRO_PROVIDER_ID}] unsupported smoothing method ${options.method}`,
			);
		}
		sessionSmooth(sessionPayload(session), options.method, options.params);
	},
};

const GYRO_PLATFORMS = [
	"web",
	"macos",
	"windows",
	"linux",
	"ios",
	"android",
] as const;

export function createGyroProviderFactories(): readonly RuntimeProviderFactory[] {
	return [createFusionFactory(), createFilterFactory()];
}

function createFusionFactory(): RuntimeProviderFactory<GyroFusionProvider> {
	const descriptor = {
		providerId: GYRO_PROVIDER_ID,
		capability: "compute.gyro.fusion/v1",
		capabilityVersion: "v1",
		priority: "fallback" as const,
		platforms: GYRO_PLATFORMS,
	};
	return {
		descriptor,
		async acquire({ sessionId }) {
			const sessions = new Set<GyroPoseSession>();
			const implementation: GyroFusionProvider = {
				methodCatalog: gyroFusionProvider.methodCatalog,
				supportedMethods: gyroFusionProvider.supportedMethods,
				async integrate(input, options) {
					const session = await gyroFusionProvider.integrate(
						{ ...input, assetId: `${sessionId}:${input.assetId}` },
						options,
					);
					sessions.add(session);
					return session;
				},
				reintegrate(session, options) {
					return gyroFusionProvider.reintegrate(session, options);
				},
				getSourceOrientation(session, timestampUs, options) {
					return gyroFusionProvider.getSourceOrientation?.(
						session,
						timestampUs,
						options,
					);
				},
				getCorrection(session, timestampUs, options) {
					return gyroFusionProvider.getCorrection(
						session,
						timestampUs,
						options,
					);
				},
				getRollingShutterCorrections(session, timestampUs, options) {
					return gyroFusionProvider.getRollingShutterCorrections(
						session,
						timestampUs,
						options,
					);
				},
				getFrameTransform(session, timestampUs) {
					return gyroFusionProvider.getFrameTransform(session, timestampUs);
				},
				updateParams(session, params, panoramic) {
					return gyroFusionProvider.updateParams(session, params, panoramic);
				},
				getTimeOriginUs(session) {
					return gyroFusionProvider.getTimeOriginUs?.(session);
				},
				release(session) {
					sessions.delete(session);
					gyroFusionProvider.release(session);
				},
			};
			return {
				descriptor,
				implementation,
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {
					for (const session of sessions) {
						gyroFusionProvider.release(session);
					}
					sessions.clear();
				},
			};
		},
	};
}

function createFilterFactory(): RuntimeProviderFactory<GyroFilterProvider> {
	const descriptor = {
		providerId: GYRO_PROVIDER_ID,
		capability: "compute.gyro.filter/v1",
		capabilityVersion: "v1",
		priority: "fallback" as const,
		platforms: GYRO_PLATFORMS,
	};
	return {
		descriptor,
		async acquire({ sessionId }) {
			return {
				descriptor,
				implementation: {
					methodCatalog: gyroFilterProvider.methodCatalog,
					supportedMethods: gyroFilterProvider.supportedMethods,
					smooth(session, options) {
						// Fusion sessions created through this scoped lease carry the
						// `${sessionId}:` asset prefix; reject sessions from other
						// scopes so a mixed provider set fails loudly.
						if (!session.assetId.startsWith(`${sessionId}:`)) {
							return Promise.reject(
								new Error(
									`[${GYRO_PROVIDER_ID}] filter session ${session.id} was not created in session scope ${sessionId}`,
								),
							);
						}
						return gyroFilterProvider.smooth(session, options);
					},
				},
				async activate() {},
				async drain() {},
				async deactivate() {},
				async dispose() {},
			};
		},
	};
}

export const gyroProviderModule: RimeCutFeatureModule = {
	id: GYRO_PROVIDER_ID,
	name: "RimeCut Gyro Provider",
	getHandlers: () => [],
	getProviders(): readonly CapabilityProvider[] {
		return [
			{
				providerId: GYRO_PROVIDER_ID,
				capability: "compute.gyro.fusion/v1",
				ownedMethodIds: PUBLIC_GYRO_METHOD_CATALOG.fusion.map(({ id }) => id),
				implementation: gyroFusionProvider,
				source: "manifest",
			},
			{
				providerId: GYRO_PROVIDER_ID,
				capability: "compute.gyro.filter/v1",
				ownedMethodIds: PUBLIC_GYRO_METHOD_CATALOG.smoothing.map(
					({ id }) => id,
				),
				implementation: gyroFilterProvider,
				source: "manifest",
			},
		];
	},
};

export default gyroProviderModule;
