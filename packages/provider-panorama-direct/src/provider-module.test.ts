import { describe, expect, test } from "bun:test";
import { validatePluginManifest } from "@rimecut/api";
import manifest from "../package.json";
import {
	createPanoramaDirectProviderFactory,
	DIRECT_PANORAMA_PROVIDER_ID,
	panoramaDirectProviderModule,
} from "./index";

describe("direct panorama provider module", () => {
	test("owns stitch capability without feature handlers", () => {
		expect(validatePluginManifest(manifest["rimecut-plugin"])).toEqual({
			valid: true,
			errors: [],
		});
		expect(panoramaDirectProviderModule.id).toBe(DIRECT_PANORAMA_PROVIDER_ID);
		expect(panoramaDirectProviderModule.getHandlers()).toEqual([]);
		expect(
			panoramaDirectProviderModule.getProviders?.()[0]?.capability,
		).toBe("compute.panorama.stitch/v1");
	});

	test("exports a session factory for the stitch capability", () => {
		expect(createPanoramaDirectProviderFactory().descriptor).toMatchObject({
			providerId: DIRECT_PANORAMA_PROVIDER_ID,
			capability: "compute.panorama.stitch/v1",
		});
	});
});
