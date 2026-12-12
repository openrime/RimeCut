import { describe, expect, test } from "bun:test";
import {
	isCompatibleApiVersion,
	pluginManifestSchema,
	validatePluginManifest,
} from "../plugin-manifest";

describe("plugin manifest validation", () => {
	test("accepts a compatible external plugin manifest", () => {
		expect(
			validatePluginManifest({
				id: "example.color-grade",
				type: "content",
				apiVersion: "^0.5.0",
				platforms: ["web", "macos"],
				requires: ["tracking"],
			}),
		).toEqual({ valid: true, errors: [] });
	});

	test("rejects malformed identifiers, platforms, and incompatible API versions", () => {
		const result = validatePluginManifest({
			id: "Not Valid",
			type: "unknown",
			apiVersion: "^1.0.0",
			platforms: ["plan9"],
		});
		expect(result.valid).toBe(false);
		expect(result.errors).toHaveLength(4);
	});

	test("accepts the explicit empty-project background activation opt-in", () => {
		expect(
			validatePluginManifest({
				id: "example.map",
				type: "content",
				apiVersion: "^0.5.0",
				activation: "empty-project-background",
			}),
		).toEqual({ valid: true, errors: [] });
		expect(
			validatePluginManifest({
				id: "example.map",
				type: "content",
				apiVersion: "^0.5.0",
				activation: "lazy",
			}).valid,
		).toBe(false);
		expect(
			validatePluginManifest({
				id: "example.map",
				type: "content",
				apiVersion: "^0.5.0",
				activation: "after-editor-ready",
			}),
		).toEqual({ valid: true, errors: [] });
	});

	test("validates package-scoped WASM resources", () => {
		expect(
			validatePluginManifest({
				id: "example.compute",
				type: "pipeline",
				apiVersion: "^0.5.0",
				wasm: [
					{
						id: "compute",
						binary: "dist/example_compute_bg.wasm",
						simd: true,
					},
				],
			}),
		).toEqual({ valid: true, errors: [] });

		const invalid = validatePluginManifest({
			id: "example.compute",
			type: "pipeline",
			apiVersion: "^0.5.0",
			wasm: [
				{ id: "compute", binary: "dist/example_compute_bg.wasm" },
				{ id: "compute", binary: "../escape.wasm", simd: "yes" },
			],
		});
		expect(invalid).toEqual({
			valid: false,
			errors: [
				"wasm entry id is duplicated: compute",
				"wasm entry binary must be a relative .wasm path",
				"wasm entry simd must be a boolean",
			],
		});
	});

	test("validates package-scoped asset resources", () => {
		expect(
			validatePluginManifest({
				id: "example.worker",
				type: "pipeline",
				apiVersion: "^0.5.0",
				assets: ["dist/controlpts/solver-worker.js"],
			}),
		).toEqual({ valid: true, errors: [] });
		expect(
			validatePluginManifest({
				id: "example.worker",
				type: "pipeline",
				apiVersion: "^0.5.0",
				assets: ["", "../escape.js"],
			}).errors,
		).toEqual([
			"asset entries must be relative plugin paths",
			"asset entries must be relative plugin paths",
		]);
	});

	test("accepts only canonical 0.5 versions", () => {
		expect(isCompatibleApiVersion("0.5.0")).toBe(true);
		expect(isCompatibleApiVersion("^0.5.0")).toBe(true);
		expect(isCompatibleApiVersion("~0.5.0")).toBe(true);
		expect(isCompatibleApiVersion("^0.4.0")).toBe(false);
		expect(isCompatibleApiVersion("^0.3.1")).toBe(false);
		expect(isCompatibleApiVersion("^0.6.0")).toBe(false);
		expect(isCompatibleApiVersion("^1.0.0")).toBe(false);
	});

	test("accepts requiresCapabilities + provides with valid capability ids", () => {
		const result = validatePluginManifest({
			id: "example.tracker",
			type: "composite",
			apiVersion: "^0.5.0",
			requiresCapabilities: [
				"runtime.ml.inference/v1",
				"compute.tracking.detect/v1",
			],
			provides: [
				{
					capability: "feature.video.tracking/v1",
					priority: "primary",
					configSchema: "dist/config.schema.json",
				},
				{
					capability: "compute.tracking.track/v1",
					priority: "fallback",
				},
			],
		});
		expect(result).toEqual({ valid: true, errors: [] });
	});

	test("rejects malformed requiresCapabilities entries", () => {
		const result = validatePluginManifest({
			id: "example.tracker",
			type: "composite",
			apiVersion: "^0.5.0",
			requiresCapabilities: [
				"gyro.filter/v1", // two segments
				"rimecut.video.inpainting/v1", // unknown scope
				"runtime.ml.inference/v1", // ok
				"runtime.ml.inference/v1", // dup
			],
		});
		expect(result.valid).toBe(false);
		expect(result.errors).toEqual(
			expect.arrayContaining([
				expect.stringContaining(
					"requiresCapabilities is not a valid capability id (expected <scope>.<domain>.<name>[.<sub>]/vN with scope in feature|compute|media|render|runtime|host): gyro.filter/v1",
				),
				expect.stringContaining(
					"requiresCapabilities is not a valid capability id (expected <scope>.<domain>.<name>[.<sub>]/vN with scope in feature|compute|media|render|runtime|host): rimecut.video.inpainting/v1",
				),
				"requiresCapabilities must not contain duplicates",
			]),
		);
	});

	test("rejects malformed provides entries and duplicates", () => {
		const result = validatePluginManifest({
			id: "example.tracker",
			type: "composite",
			apiVersion: "^0.5.0",
			provides: [
				{ capability: "compute.tracking.track/v1" },
				{ capability: "compute.tracking.track/v1" }, // dup
				{ capability: "Not.Valid/v1" }, // grammar fail
				{ capability: "compute.tracking.track/v1", priority: "high" }, // bad priority
				{
					capability: "compute.tracking.track/v1",
					configSchema: "../escape.json", // unsafe path
				},
				{ capability: "compute.tracking.track/v1", configSchema: "config.txt" }, // wrong suffix
				{ notCapability: true }, // missing capability
			],
		});
		expect(result.valid).toBe(false);
		expect(result.errors).toEqual(
			expect.arrayContaining([
				"provides capability is duplicated: compute.tracking.track/v1",
				expect.stringContaining(
					"provides.capability is not a valid capability id",
				),
				'provides entry priority must be "primary" or "fallback"',
				"provides entry configSchema must be a relative .json path",
				"provides entry capability must be a string",
			]),
		);
	});

	test("allows content plugins with no provided capabilities", () => {
		expect(
			validatePluginManifest({
				id: "map-view",
				type: "content",
				apiVersion: "^0.5.0",
			}),
		).toEqual({ valid: true, errors: [] });
	});

	test("publishes manifest schema v5 with provider declaration fields", () => {
		expect(pluginManifestSchema.$id).toEndWith("plugin-manifest-v5.json");
		expect(pluginManifestSchema.properties.provides.items.properties).toEqual(
			expect.objectContaining({
				capability: expect.any(Object),
				priority: expect.any(Object),
				configSchema: expect.any(Object),
			}),
		);
		expect(
			pluginManifestSchema.properties.requiresCapabilities.uniqueItems,
		).toBe(true);
	});
});
