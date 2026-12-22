import { afterEach, expect, test } from "bun:test";
import type {
	GyroFilterProvider,
	GyroFusionProvider,
	GyroPoseSession,
} from "@rimecut/gyro-contract";
import { buildStabilizationPass } from "../scene";
import { prepareBasicStabilization } from "../runtime";
import {
	getGyroPoseSession,
	releaseAllGyroSessions,
	releaseGyroSession,
	setGyroPoseSession,
	setGyroSessionProviders,
} from "../pose-sessions";
import { getActiveGyroMethodCatalog } from "../method-catalog";

const session: GyroPoseSession = {
	id: "cache-session",
	assetId: "cache-asset",
	payload: {},
};

afterEach(() => {
	releaseAllGyroSessions();
	setGyroSessionProviders(null);
});

test("discards a provisional frame transform after async preparation", async () => {
	const ready = Promise.withResolvers<boolean>();
	let matrix = 1;
	const timestamps: number[] = [];
	const catalog = getActiveGyroMethodCatalog();
	const fusion: GyroFusionProvider = {
		methodCatalog: catalog,
		supportedMethods: [1],
		async integrate() {
			return session;
		},
		reintegrate() {},
		getCorrection: () => undefined,
		getRollingShutterCorrections: () => undefined,
		getFrameTransform(_session, timestampUs) {
			timestamps.push(timestampUs);
			const data = new Float32Array(25);
			data[2] = 1920;
			data[3] = 1080;
			data[4] = 1000;
			data[5] = 1000;
			data[6] = 960;
			data[7] = 540;
			data[12] = 1;
			data[15] = 1;
			data.fill(matrix, 16);
			return data;
		},
		updateParams() {},
		prepareFrame: () => ready.promise,
		release() {},
	};
	const filter: GyroFilterProvider = {
		methodCatalog: catalog,
		supportedMethods: [1],
		async smooth() {},
	};
	const providers = { fusion, filter };
	setGyroSessionProviders(providers);
	setGyroPoseSession(session.assetId, session, providers);
	const contribution = buildStabilizationPass({
		params: { "gyro.enabled": true },
		mediaAsset: {
			id: session.assetId,
			width: 1920,
			height: 1080,
			fps: 30,
			duration: 10,
			gyro: { hasImu: true, hasQuaternions: false },
		},
	}) as {
		preTransformPassResolver(input: {
			localTime: number;
			sourcePtsUs: number;
		}): Array<{
			bindings: { matrices: { data: number[] } };
		}>;
	};
	const frame = { localTime: 4_000, sourcePtsUs: 33_332 };
	const provisional = contribution.preTransformPassResolver(frame);
	expect(provisional[0].bindings.matrices.data[0]).toBe(1);
	matrix = 2;
	ready.resolve(true);
	await ready.promise;
	await Promise.resolve();
	const prepared = contribution.preTransformPassResolver(frame);
	expect(prepared[0].bindings.matrices.data[0]).toBe(2);
	expect(timestamps).toEqual([33_332, 33_332]);
});

test("Withholds session publication until initial async updateParams finishes, deduplicates follow-up pass checks, and recovers if initial updateParams fails", async () => {
	const catalog = getActiveGyroMethodCatalog();
	const updateGate = Promise.withResolvers<void>();
	let failFirstUpdate = true;
	let updateCalls = 0;
	const releases: string[] = [];
	const fusion: GyroFusionProvider = {
		methodCatalog: catalog,
		supportedMethods: [1],
		async integrate(input) {
			return {
				id: `session:${updateCalls}`,
				assetId: input.assetId,
				payload: {},
			};
		},
		reintegrate() {},
		getCorrection: () => undefined,
		getRollingShutterCorrections: () => undefined,
		getFrameTransform() {
			const data = new Float32Array(25);
			data[2] = 1920;
			data[3] = 1080;
			data[4] = 1000;
			data[5] = 1000;
			data[6] = 960;
			data[7] = 540;
			data[12] = 1;
			data[15] = 1;
			data.fill(7, 16);
			return data;
		},
		async updateParams() {
			updateCalls++;
			if (failFirstUpdate) {
				failFirstUpdate = false;
				throw new Error("telemetry not yet committed");
			}
			await updateGate.promise;
		},
		release(released) {
			releases.push(released.id);
		},
	};
	const filter: GyroFilterProvider = {
		methodCatalog: catalog,
		supportedMethods: [1],
		async smooth() {},
	};
	setGyroSessionProviders({ fusion, filter });
	const mediaAsset = {
		id: "init-race-asset",
		width: 1920,
		height: 1080,
		fps: 30,
		duration: 10,
		gyro: { hasImu: true, hasQuaternions: false },
	};

	await expect(
		prepareBasicStabilization("init-race-asset", mediaAsset, {
			"gyro.enabled": true,
		}),
	).rejects.toThrow("telemetry not yet committed");
	expect(getGyroPoseSession("init-race-asset")).toBeUndefined();
	expect(releases).toEqual(["session:0"]);

	const pendingInit = prepareBasicStabilization("init-race-asset", mediaAsset, {
		"gyro.enabled": true,
	});
	await Promise.resolve();
	await Promise.resolve();
	// Render passes arriving while async updateParams is still pending must not
	// observe an unconfigured session or trigger a competing updateParams call.
	expect(getGyroPoseSession("init-race-asset")).toBeUndefined();
	buildStabilizationPass({
		params: { "gyro.enabled": true },
		mediaAsset,
	});
	expect(updateCalls).toBe(2);

	updateGate.resolve();
	await pendingInit;
	expect(getGyroPoseSession("init-race-asset")?.id).toBe("session:1");

	// The first render pass after prepare settles must not re-run updateParams
	// for the identical parameter fingerprint.
	buildStabilizationPass({
		params: { "gyro.enabled": true },
		mediaAsset,
	});
	expect(updateCalls).toBe(2);
});

test("retries failed async updateParams on subsequent renders and clears cached fingerprints on releaseGyroSession", async () => {
	const catalog = getActiveGyroMethodCatalog();
	let shouldFail = true;
	let updateCalls = 0;
	let matrixValue = 3;
	let configuredMatrixValue = 9;
	const fusion: GyroFusionProvider = {
		methodCatalog: catalog,
		supportedMethods: [1],
		async integrate() {
			return session;
		},
		reintegrate() {},
		getCorrection: () => undefined,
		getRollingShutterCorrections: () => undefined,
		getFrameTransform() {
			const data = new Float32Array(25);
			data[2] = 1920;
			data[3] = 1080;
			data[4] = 1000;
			data[5] = 1000;
			data[6] = 960;
			data[7] = 540;
			data[12] = 1;
			data[15] = 1;
			data.fill(matrixValue, 16);
			return data;
		},
		async updateParams() {
			updateCalls++;
			if (shouldFail) {
				shouldFail = false;
				throw new Error("transient parameter update failure");
			}
			matrixValue = configuredMatrixValue;
		},
		release() {},
	};
	const filter: GyroFilterProvider = {
		methodCatalog: catalog,
		supportedMethods: [1],
		async smooth() {},
	};
	const providers = { fusion, filter };
	setGyroSessionProviders(providers);
	setGyroPoseSession(session.assetId, session, providers);
	const mediaAsset = {
		id: session.assetId,
		width: 1920,
		height: 1080,
		fps: 30,
		duration: 10,
		gyro: { hasImu: true, hasQuaternions: false },
	};

	buildStabilizationPass({
		params: { "gyro.enabled": true },
		mediaAsset,
	});
	await Promise.resolve();
	await Promise.resolve();
	expect(updateCalls).toBe(1);

	// Subsequent render must retry updateParams because the previous attempt rejected.
	const secondPass = buildStabilizationPass({
		params: { "gyro.enabled": true },
		mediaAsset,
	}) as {
		preTransformPassResolver(input: {
			localTime: number;
			sourcePtsUs: number;
		}): Array<{ bindings: { matrices: { data: number[] } } }>;
	};
	await Promise.resolve();
	await Promise.resolve();
	expect(updateCalls).toBe(2);
	const resolved = secondPass.preTransformPassResolver({
		localTime: 4_000,
		sourcePtsUs: 33_332,
	});
	expect(resolved[0]?.bindings.matrices.data[0]).toBe(9);

	// Releasing and recreating a session for the same assetId must clear both
	// cached fingerprints and frame transforms so the new session configures cleanly.
	releaseGyroSession(session.assetId);
	configuredMatrixValue = 12;
	setGyroPoseSession(session.assetId, session, providers);
	const recreatedPass = buildStabilizationPass({
		params: { "gyro.enabled": true },
		mediaAsset,
	}) as {
		preTransformPassResolver(input: {
			localTime: number;
			sourcePtsUs: number;
		}): Array<{ bindings: { matrices: { data: number[] } } }>;
	};
	await Promise.resolve();
	await Promise.resolve();
	expect(updateCalls).toBe(3);
	const recreated = recreatedPass.preTransformPassResolver({
		localTime: 4_000,
		sourcePtsUs: 33_332,
	});
	expect(recreated[0]?.bindings.matrices.data[0]).toBe(12);
});
