import { describe, expect, test } from "bun:test";
import { validatePluginManifest } from "@rimecut/api";
import manifest from "../package.json";
import {
	GYRO_PROVIDER_ID,
	createGyroProviderFactories,
	gyroFilterProvider,
	gyroFusionProvider,
	gyroProviderModule,
} from "./index";
describe("gyro provider module", () => {
	test("owns both gyro algorithm capability declarations", () => {
		const declared = manifest["rimecut-plugin"];
		expect(validatePluginManifest(declared)).toEqual({
			valid: true,
			errors: [],
		});
		expect(declared.provides.map((entry) => entry.capability)).toEqual([
			"compute.gyro.fusion/v1",
			"compute.gyro.filter/v1",
		]);
	});

	test("registers matching providers without feature handlers", () => {
		expect(gyroProviderModule.id).toBe(GYRO_PROVIDER_ID);
		expect(gyroProviderModule.getHandlers()).toEqual([]);
		expect(
			gyroProviderModule
				.getProviders?.()
				.map((entry) => [entry.providerId, entry.capability]),
		).toEqual([
			[GYRO_PROVIDER_ID, "compute.gyro.fusion/v1"],
			[GYRO_PROVIDER_ID, "compute.gyro.filter/v1"],
		]);
	});

	test("exports session factories for both declared capabilities", () => {
		expect(
			createGyroProviderFactories().map((factory) => [
				factory.descriptor.providerId,
				factory.descriptor.capability,
			]),
		).toEqual([
			[GYRO_PROVIDER_ID, "compute.gyro.fusion/v1"],
			[GYRO_PROVIDER_ID, "compute.gyro.filter/v1"],
		]);
	});

	test("advertises only Public gyro methods", () => {
		expect(
			gyroProviderModule
				.getProviders?.()
				.map((entry) => entry.implementation.methodCatalog),
		).toEqual([
			{
				modes: ["offline"],
				fusion: [expect.objectContaining({ id: "gyro", wasmMethod: 1 })],
				smoothing: [
					expect.objectContaining({ id: "frameIir", wasmMethod: 10 }),
					expect.objectContaining({ id: "fixed", wasmMethod: 3 }),
				],
				defaults: {
					mode: "offline",
					fusion: "gyro",
					smoothing: "frameIir",
					panoramaSmoothing: "frameIir",
				},
			},
			expect.any(Object),
		]);
		expect(gyroFusionProvider.supportedMethods).toEqual([1]);
		expect(gyroFilterProvider.supportedMethods).toEqual([10, 3]);
	});

	test("rejects unadvertised method ids before invoking WASM", async () => {
		await expect(
			gyroFusionProvider.integrate(
				{ assetId: "asset", sourceInfo: { hasImu: true } },
				{ method: 9, gravityAssist: true },
			),
		).rejects.toThrow("unsupported fusion method 9");
		await expect(
			gyroFilterProvider.smooth("asset", {
				method: 8,
				params: new Float64Array(),
			}),
		).rejects.toThrow("unsupported smoothing method 8");
	});
});
