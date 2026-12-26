import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	PluginHostContext,
	validatePluginManifest,
	type PluginHost,
} from "@rimecut/api";
import manifest from "../../package.json";
import panoramaFeature from "../index";
import { PanoramicBadge } from "../panorama-badge";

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

	test("does not bundle premium adaptive stitch mode labels in public i18n catalogs", () => {
		const messages = panoramaFeature.i18n?.messages ?? {};
		for (const catalog of Object.values(messages)) {
			expect(Object.hasOwn(catalog, "stitch_mode.nn-features")).toBe(false);
			expect(Object.hasOwn(catalog, "stitch_mode.opflow-fusion")).toBe(false);
			expect(Object.hasOwn(catalog, "stitch_mode.opflow")).toBe(false);
			expect(Object.hasOwn(catalog, "stitch_mode.direct")).toBe(true);
		}
	});

	test("renders PanoramicBadge safely outside PluginHostProvider and localizes when host context is mounted", () => {
		const standaloneHtml = renderToStaticMarkup(
			createElement(PanoramicBadge, { needsStitching: true }),
		);
		expect(standaloneHtml).toContain('title="360°"');
		expect(standaloneHtml).toContain('aria-label="360°"');

		const host = {
			t: (key: string) =>
				key === "plugin.panorama.badge.raw" ? "360°（未拼接）" : key,
			locale: "zh-CN",
		} as unknown as PluginHost;
		const hostedHtml = renderToStaticMarkup(
			createElement(
				PluginHostContext.Provider,
				{ value: host },
				createElement(PanoramicBadge, { needsStitching: true }),
			),
		);
		expect(hostedHtml).toContain('title="360°（未拼接）"');
		expect(hostedHtml).toContain('aria-label="360°（未拼接）"');
	});
});
