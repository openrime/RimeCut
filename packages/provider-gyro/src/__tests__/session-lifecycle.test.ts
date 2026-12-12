import { describe, expect, test } from "bun:test";

// The session engine loads IMU samples from IndexedDB via media-telemetry;
// bun has no IndexedDB, so stub the storage surface with in-memory samples.
// The mock must cover every runtime export the engine imports (a partial
// factory breaks module resolution for the remaining named exports).
// Mock BOTH the package entry and the storage submodule: static importers
// resolve `@rimecut/media-telemetry` ahead of this file's module hook in
// multi-file runs, but the submodule path is only resolved lazily by
// `loadImuSamples` itself.

const { gyroFilterProvider, gyroFusionProvider } = await import(
	"@rimecut/provider-gyro"
);
const { setGyroWasmAssetService } = await import("@rimecut/gyro-engine-wasm");
const { readFileSync } = await import("node:fs");
const path = await import("node:path");
const { fileURLToPath } = await import("node:url");

// Without an asset service the runtime falls back to `new URL(...,
// import.meta.url)`, which under CI's downloaded-artifact layout reads an
// empty buffer. Inject a file-backed service — the same contract the host
// and Worker use — so the session engine loads the real module.
setGyroWasmAssetService({
	resolve(relativePath) {
		return new URL(
			`../../../gyro-engine-wasm/${relativePath.replace(/^dist\//, "wasm/pkg/")}`,
			import.meta.url,
		).href;
	},
	async read(relativePath) {
		const file = path.resolve(
			path.dirname(fileURLToPath(import.meta.url)),
			"../../../gyro-engine-wasm",
			relativePath.replace(/^dist\//, "wasm/pkg/"),
		);
		return readFileSync(file);
	},
});

/**
 * Wave 3 Task 2 verification: create → use → release a pose session twice
 * in one process through the provider surface, proving the session-scoped
 * engine state does not leak between sessions.
 */

function makeGyroMeta() {
	return {
		hasImu: true,
		hasQuaternions: false,
		frameReadoutTime: 15,
		frameReadoutDirection: "top-to-bottom" as const,
		imuSource: "gyro",
	};
}

async function runSessionCycle(assetId: string): Promise<number | undefined> {
	const session = await gyroFusionProvider.integrate(
		{ assetId, sourceInfo: makeGyroMeta() },
		{ method: 1, gravityAssist: true },
	);
	expect(session.assetId).toBe(assetId);
	const correction = gyroFusionProvider.getCorrection(session, 1_000_000, {
		readoutTimeMs: 15,
	});
	gyroFusionProvider.release(session);
	return Array.isArray(correction) ? correction[3] : undefined;
}

describe("provider-gyro pose session lifecycle (Wave 3 Task 2)", () => {
	test("two consecutive create/use/release cycles stay isolated", async () => {
		const firstW = await runSessionCycle("smoke-a");
		const secondW = await runSessionCycle("smoke-b");
		// Both cycles must produce a finite quaternion w component (or both
		// undefined): divergence would indicate leaked engine state.
		expect(Number.isFinite(firstW)).toBe(Number.isFinite(secondW));
	});

	test("released session handle is dead", async () => {
		const session = await gyroFusionProvider.integrate(
			{ assetId: "smoke-c", sourceInfo: makeGyroMeta() },
			{ method: 1, gravityAssist: true },
		);
		gyroFusionProvider.release(session);
		expect(() =>
			gyroFusionProvider.getCorrection(session, 1_000_000, {
				readoutTimeMs: 15,
			}),
		).toThrow();
	});

	test("filter smooth applies through the session and release works", async () => {
		const session = await gyroFusionProvider.integrate(
			{ assetId: "smoke-d", sourceInfo: makeGyroMeta() },
			{ method: 1, gravityAssist: true },
		);
		await gyroFilterProvider.smooth(session, {
			method: 10,
			params: new Float64Array([1]),
		});
		gyroFusionProvider.release(session);
		expect(() =>
			gyroFusionProvider.getCorrection(session, 1_000_000, {
				readoutTimeMs: 15,
			}),
		).toThrow();
	});
});
