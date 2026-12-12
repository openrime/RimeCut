import { expect, test } from "bun:test";
import type {
	GyroFilterProvider,
	GyroFusionProvider,
	GyroMethodCatalog,
	GyroPoseSession,
} from "@rimecut/gyro-contract";
import {
	releaseGyroSession,
	setGyroPoseSession,
	setGyroSessionProviders,
} from "../pose-sessions";
import {
	getRollingShutterCorrections,
	getStabilizationCorrection,
} from "../runtime";

const catalog: GyroMethodCatalog = {
	modes: ["offline"],
	fusion: [{ id: "test", label: "Test", wasmMethod: 1, modes: ["offline"] }],
	smoothing: [
		{
			id: "test",
			label: "Test",
			wasmMethod: 1,
			modes: ["offline"],
			scope: "all",
		},
	],
	defaults: {
		mode: "offline",
		fusion: "test",
		smoothing: "test",
		panoramaSmoothing: "test",
	},
};

const session: GyroPoseSession = {
	id: "basis-normalization",
	assetId: "basis-normalization",
	payload: undefined,
};

const fusion: GyroFusionProvider = {
	supportedMethods: [1],
	methodCatalog: catalog,
	async integrate() {
		return session;
	},
	reintegrate() {},
	getCorrection() {
		return [0.8, 0.6, 0, 0];
	},
	getRollingShutterCorrections() {
		return [0.8, 0.6, 0, 0, Math.SQRT1_2, 0, Math.SQRT1_2, 0];
	},
	getFrameTransform() {
		return undefined;
	},
	updateParams() {},
	release() {},
};

const filter: GyroFilterProvider = {
	supportedMethods: [1],
	methodCatalog: catalog,
	async smooth() {},
};

function expectUnitQuaternions(values: readonly number[]): void {
	for (let index = 0; index < values.length; index += 4) {
		expect(Math.hypot(...values.slice(index, index + 4))).toBeCloseTo(1, 12);
	}
}

test("basis conversion preserves unit stabilization rotations", () => {
	setGyroSessionProviders({ fusion, filter });
	setGyroPoseSession(session.assetId, session);
	const targetBasis = [0.99, 0.02, -0.01, 0.03] as const;

	try {
		const correction = getStabilizationCorrection(session.assetId, 1_000_000, {
			readoutTimeMs: 0,
			targetBasis,
		});
		const rolling = getRollingShutterCorrections(session.assetId, 1_000_000, {
			readoutTimeMs: 10,
			direction: 0,
			sampleCount: 2,
			targetBasis,
		});

		expect(correction).toBeDefined();
		expect(rolling).toBeDefined();
		expectUnitQuaternions(correction ?? []);
		expectUnitQuaternions(rolling ?? []);
	} finally {
		releaseGyroSession(session.assetId);
		setGyroSessionProviders(null);
	}
});
