import { describe, expect, test } from "bun:test";
import { validatePluginManifest } from "@rimecut/api";
import manifest from "../../package.json";
import panoramaFeature from "../index";

describe("panorama framework manifest", () => {
	test("provides runtime services while requiring the stitch algorithm", () => {
		const declared = manifest["rimecut-plugin"];
		expect(declared.requiresCapabilities).toEqual([
			"compute.panorama.stitch/v1",
		]);
		expect(declared.provides).toEqual([
			{ capability: "render.frame.compositor/v1" },
		]);
		expect(
			panoramaFeature.getProviders?.().map(({ capability }) => capability),
		).toEqual(["render.frame.compositor/v1"]);
		expect(declared.apiVersion).toBe("^0.5.0");
	});

	test("passes @rimecut/api schema validation", () => {
		expect(validatePluginManifest(manifest["rimecut-plugin"])).toEqual({
			valid: true,
			errors: [],
		});
	});
});
