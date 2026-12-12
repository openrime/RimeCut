import { expect, test } from "bun:test";
import type { PluginManifest } from "@rimecut/api";
import { planPluginActivation } from "../activation-plan";
import { isSafeEmptyProject } from "../empty-project";

const optional: PluginManifest = {
	id: "map-view",
	type: "content",
	apiVersion: "^0.5.0",
	activation: "empty-project-background",
};
const lateOptional: PluginManifest = {
	...optional,
	id: "map-view",
	activation: "after-editor-ready",
};
const eager: PluginManifest = {
	id: "legacy",
	type: "content",
	apiVersion: "^0.5.0",
};

test("only audited safe content leaves the empty-project barrier", () => {
	expect(
		planPluginActivation([optional, eager], true, new Set(["map-view"])),
	).toEqual(new Set(["map-view"]));
	expect(
		planPluginActivation([optional, eager], false, new Set(["map-view"])).size,
	).toBe(0);
	expect(
		planPluginActivation(
			[{ ...lateOptional, requires: ["org.rimecut.gyro"] }],
			true,
			new Set(["map-view"]),
		),
	).toEqual(new Set(["map-view"]));
	expect(
		planPluginActivation([optional], false, new Set(["map-view"])).size,
	).toBe(0);
});

test("foreground dependencies and all providers remain eager", () => {
	const provider = {
		...optional,
		id: "provider",
		provides: [{ capability: "compute.example.test/v1" }],
	};
	expect(
		planPluginActivation(
			[optional, provider, { ...eager, requires: ["map-view"] }],
			true,
			new Set(["map-view"]),
		).size,
	).toBe(0);
});

test("invalid manifests and unapproved deferred IDs fail closed", () => {
	expect(
		planPluginActivation(
			[{ ...optional, activation: "unknown" as never }],
			true,
			new Set(["map-view"]),
		).size,
	).toBe(0);
	expect(
		planPluginActivation(
			[{ ...optional, id: "external" }],
			true,
			new Set(["external"]),
		).size,
	).toBe(0);
	expect(
		isSafeEmptyProject(
			{
				metadata: { id: "p" },
				scenes: [],
				projectPluginData: { id: "external" },
			},
			0,
		),
	).toBe(false);
});

test("duplicate identities cannot cross activation stages", () => {
	expect(
		planPluginActivation(
			[optional, { ...eager, id: optional.id }],
			true,
			new Set(["map-view"]),
		).size,
	).toBe(0);
});
