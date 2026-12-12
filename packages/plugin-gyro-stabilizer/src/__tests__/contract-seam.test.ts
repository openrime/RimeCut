import { describe, expect, test } from "bun:test";
import { validatePluginManifest } from "@rimecut/api";
import manifest from "../../package.json";
import gyroStabilizerFeatureModule from "../index";

describe("gyro-stabilizer plugin manifest", () => {
	test("provides stabilization while requiring gyro algorithms", () => {
		const declared = manifest["rimecut-plugin"];
		expect(declared.requiresCapabilities).toEqual([
			"compute.gyro.fusion/v1",
			"compute.gyro.filter/v1",
		]);
		expect(declared.provides).toEqual([
			{ capability: "feature.video.stabilization/v1" },
		]);
		expect(
			gyroStabilizerFeatureModule
				.getProviders?.()
				.map(({ capability }) => capability),
		).toEqual(["feature.video.stabilization/v1"]);
		expect(declared.apiVersion).toBe("^0.5.0");
	});

	test("passes @rimecut/api schema validation", () => {
		expect(validatePluginManifest(manifest["rimecut-plugin"])).toEqual({
			valid: true,
			errors: [],
		});
	});
});
