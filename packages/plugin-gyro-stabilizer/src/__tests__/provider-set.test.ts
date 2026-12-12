import { afterEach, expect, test } from "bun:test";
import type {
	GyroFilterProvider,
	GyroFusionProvider,
	GyroMethodCatalog,
	GyroPoseSession,
} from "@rimecut/gyro-contract";
import {
	getGyroSessionProviders,
	releaseAllGyroSessions,
	releaseGyroSession,
	setGyroPoseSession,
	setGyroSessionProviders,
} from "../pose-sessions";
import { stabilizerService } from "../stabilizer-service";

const catalogA: GyroMethodCatalog = {
	modes: ["offline"],
	fusion: [],
	smoothing: [],
	defaults: {
		mode: "offline",
		fusion: "fusion-a",
		smoothing: "smooth-a",
		panoramaSmoothing: "smooth-a",
	},
};
const catalogB: GyroMethodCatalog = {
	...catalogA,
	defaults: { ...catalogA.defaults, fusion: "fusion-b" },
};

function providers(
	catalog: GyroMethodCatalog,
	releases: string[],
	supportsWorkerPreview = true,
) {
	const fusion: GyroFusionProvider = {
		methodCatalog: catalog,
		supportedMethods: [],
		supportsWorkerPreview: () => supportsWorkerPreview,
		async integrate() {
			throw new Error("not used");
		},
		reintegrate() {},
		getCorrection() {
			return undefined;
		},
		getRollingShutterCorrections() {
			return undefined;
		},
		getFrameTransform() {
			return undefined;
		},
		updateParams() {},
		release(session) {
			releases.push(session.id);
		},
	};
	const filter: GyroFilterProvider = {
		methodCatalog: catalog,
		supportedMethods: [],
		async smooth() {},
	};
	return { fusion, filter };
}

afterEach(() => {
	releaseAllGyroSessions();
	setGyroSessionProviders(null);
});

test("rejects a mixed fusion/filter provider pair", () => {
	const first = providers(catalogA, []);
	const second = providers(catalogB, []);
	expect(() =>
		setGyroSessionProviders({ fusion: first.fusion, filter: second.filter }),
	).toThrow("atomic provider pair");
});

test("releases a session through the provider pair that created it", () => {
	const firstReleases: string[] = [];
	const secondReleases: string[] = [];
	const first = providers(catalogA, firstReleases);
	const second = providers(catalogB, secondReleases);
	setGyroSessionProviders(first);
	const session: GyroPoseSession = {
		id: "session-a",
		assetId: "asset",
		payload: {},
	};
	setGyroPoseSession("asset", session, first);
	setGyroSessionProviders(second);
	expect(getGyroSessionProviders("asset")).toBe(first);
	releaseGyroSession("asset");
	expect(firstReleases).toEqual(["session-a"]);
	expect(secondReleases).toEqual([]);
});

test("delegates Worker preview compatibility to the active fusion provider", () => {
	const active = providers(catalogA, [], false);
	setGyroSessionProviders(active);
	expect(stabilizerService.supportsWorkerPreview?.()).toBe(false);
});
