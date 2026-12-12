import { afterEach, expect, test } from "bun:test";
import type {
	GyroFilterProvider,
	GyroFusionProvider,
	GyroPoseSession,
} from "@rimecut/gyro-contract";
import { buildStabilizationPass } from "../scene";
import {
	releaseAllGyroSessions,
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
