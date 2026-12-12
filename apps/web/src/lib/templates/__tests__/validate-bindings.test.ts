import { describe, expect, test, beforeEach } from "bun:test";
import {
	ParamResolver,
	findElementInScene,
	findTrackInScene,
	setNestedProp,
	getNestedProp,
} from "@/lib/templates/param-resolver";
import type { TScene } from "@/lib/timeline/types";
import type { TemplateParamDefinition } from "@/lib/templates/types";
import {
	scene,
	videoElement,
	textElement,
	videoTrack,
	textTrack,
	effect,
	ZERO,
	mt,
} from "@/test-utils/factories";

let testScene: TScene;
let resolver: ParamResolver;

beforeEach(() => {
	const fx = effect({ id: "fx-1" });
	const vid = videoElement({ id: "vid-1", effects: [fx] });
	const txt = textElement({ id: "txt-1" });

	testScene = scene({
		tracks: {
			overlay: [
				textTrack({ id: "track-text", elements: [txt] }),
			],
			main: videoTrack({
				id: "track-main",
				name: "Main Track",
				elements: [vid],
			}),
			audio: [],
		},
	});

	resolver = new ParamResolver();
});

function param(
	key: string,
	bindings: TemplateParamDefinition["bindings"],
): TemplateParamDefinition {
	return {
		key,
		label: key,
		type: "text",
		default: "",
		bindings,
	};
}

describe("validateBindings", () => {
	describe("element-prop", () => {
		test("valid when element exists", () => {
			const p = param("title", [
				{ target: { type: "element-prop", elementId: "vid-1", path: "params.content" } },
			]);
			const results = resolver.validateBindings(testScene, [p]);
			expect(results).toHaveLength(1);
			expect(results[0].valid).toBe(true);
		});

		test("invalid when element not found", () => {
			const p = param("title", [
				{ target: { type: "element-prop", elementId: "nonexistent", path: "params.content" } },
			]);
			const results = resolver.validateBindings(testScene, [p]);
			expect(results[0].valid).toBe(false);
			expect(results[0].error).toContain("nonexistent");
		});
	});

	describe("effect-param", () => {
		test("valid when element and effect exist", () => {
			const p = param("intensity", [
				{
					target: {
						type: "effect-param",
						elementId: "vid-1",
						effectId: "fx-1",
						paramKey: "intensity",
					},
				},
			]);
			const results = resolver.validateBindings(testScene, [p]);
			expect(results[0].valid).toBe(true);
		});

		test("invalid when element not found", () => {
			const p = param("intensity", [
				{
					target: {
						type: "effect-param",
						elementId: "nonexistent",
						effectId: "fx-1",
						paramKey: "intensity",
					},
				},
			]);
			const results = resolver.validateBindings(testScene, [p]);
			expect(results[0].valid).toBe(false);
			expect(results[0].error).toContain("nonexistent");
		});

		test("invalid when element has no effects", () => {
			const p = param("intensity", [
				{
					target: {
						type: "effect-param",
						elementId: "txt-1",
						effectId: "fx-1",
						paramKey: "intensity",
					},
				},
			]);
			const results = resolver.validateBindings(testScene, [p]);
			expect(results[0].valid).toBe(false);
			expect(results[0].error).toContain("no effects");
		});

		test("invalid when effect not found on element", () => {
			const p = param("intensity", [
				{
					target: {
						type: "effect-param",
						elementId: "vid-1",
						effectId: "nonexistent",
						paramKey: "intensity",
					},
				},
			]);
			const results = resolver.validateBindings(testScene, [p]);
			expect(results[0].valid).toBe(false);
			expect(results[0].error).toContain("nonexistent");
		});
	});

	describe("track-prop", () => {
		test("valid when track exists", () => {
			const p = param("trackName", [
				{ target: { type: "track-prop", trackId: "track-main", path: "name" } },
			]);
			const results = resolver.validateBindings(testScene, [p]);
			expect(results[0].valid).toBe(true);
		});

		test("invalid when track not found", () => {
			const p = param("trackName", [
				{ target: { type: "track-prop", trackId: "nonexistent", path: "name" } },
			]);
			const results = resolver.validateBindings(testScene, [p]);
			expect(results[0].valid).toBe(false);
			expect(results[0].error).toContain("nonexistent");
		});
	});

	describe("scene-prop", () => {
		test("always valid", () => {
			const p = param("sceneName", [
				{ target: { type: "scene-prop", path: "name" } },
			]);
			const results = resolver.validateBindings(testScene, [p]);
			expect(results[0].valid).toBe(true);
		});
	});

	describe("mixed bindings", () => {
		test("validates each binding independently", () => {
			const p = param("mixed", [
				{ target: { type: "element-prop", elementId: "vid-1", path: "name" } },
				{ target: { type: "element-prop", elementId: "nonexistent", path: "name" } },
			]);
			const results = resolver.validateBindings(testScene, [p]);
			expect(results).toHaveLength(2);
			expect(results[0].valid).toBe(true);
			expect(results[1].valid).toBe(false);
		});

		test("returns empty for no bindings", () => {
			const p = param("empty", []);
			const results = resolver.validateBindings(testScene, [p]);
			expect(results).toHaveLength(0);
		});

		test("includes paramKey and bindingIndex in results", () => {
			const p = param("myParam", [
				{ target: { type: "element-prop", elementId: "vid-1", path: "name" } },
			]);
			const results = resolver.validateBindings(testScene, [p]);
			expect(results[0].paramKey).toBe("myParam");
			expect(results[0].bindingIndex).toBe(0);
		});
	});
});

describe("applyParams", () => {
	test("applies element-prop binding", () => {
		const p = param("title", [
			{ target: { type: "element-prop", elementId: "vid-1", path: "name" } },
		]);
		const result = resolver.applyParams(testScene, [p], { title: "New Name" });
		const element = findElementInScene(result, "vid-1");
		expect(element?.name).toBe("New Name");
	});

	test("applies effect-param binding", () => {
		const p: TemplateParamDefinition = {
			key: "intensity",
			label: "Intensity",
			type: "number",
			default: 0.5,
			bindings: [
				{
					target: {
						type: "effect-param",
						elementId: "vid-1",
						effectId: "fx-1",
						paramKey: "intensity",
					},
				},
			],
		};
		const result = resolver.applyParams(testScene, [p], { intensity: 0.8 });
		const element = findElementInScene(result, "vid-1") as { effects?: { id: string; params: Record<string, unknown> }[] };
		const fx = element?.effects?.find((e) => e.id === "fx-1");
		expect(fx?.params.intensity).toBe(0.8);
	});

	test("applies scene-prop binding", () => {
		const p = param("sceneName", [
			{ target: { type: "scene-prop", path: "name" } },
		]);
		const result = resolver.applyParams(testScene, [p], {
			sceneName: "Updated Scene",
		});
		expect(result.name).toBe("Updated Scene");
	});

	test("uses default when value not provided", () => {
		const p: TemplateParamDefinition = {
			key: "title",
			label: "Title",
			type: "text",
			default: "Default Title",
			bindings: [
				{ target: { type: "element-prop", elementId: "vid-1", path: "name" } },
			],
		};
		const result = resolver.applyParams(testScene, [p], {});
		const element = findElementInScene(result, "vid-1");
		expect(element?.name).toBe("Default Title");
	});

	test("does not mutate original scene", () => {
		const originalName = testScene.name;
		const p = param("sceneName", [
			{ target: { type: "scene-prop", path: "name" } },
		]);
		resolver.applyParams(testScene, [p], { sceneName: "Changed" });
		expect(testScene.name).toBe(originalName);
	});
});

describe("findElementInScene", () => {
	test("finds element in main track", () => {
		expect(findElementInScene(testScene, "vid-1")?.id).toBe("vid-1");
	});

	test("finds element in overlay track", () => {
		expect(findElementInScene(testScene, "txt-1")?.id).toBe("txt-1");
	});

	test("returns null for nonexistent element", () => {
		expect(findElementInScene(testScene, "nonexistent")).toBeNull();
	});
});

describe("findTrackInScene", () => {
	test("finds main track", () => {
		expect(findTrackInScene(testScene, "track-main")?.id).toBe("track-main");
	});

	test("finds overlay track", () => {
		expect(findTrackInScene(testScene, "track-text")?.id).toBe("track-text");
	});

	test("returns null for nonexistent track", () => {
		expect(findTrackInScene(testScene, "nonexistent")).toBeNull();
	});
});

describe("setNestedProp", () => {
	test("sets top-level property", () => {
		const obj: Record<string, unknown> = { a: 1 };
		setNestedProp(obj, "a", 2);
		expect(obj.a).toBe(2);
	});

	test("sets nested property", () => {
		const obj: Record<string, unknown> = { a: { b: 1 } };
		setNestedProp(obj, "a.b", 2);
		expect((obj.a as Record<string, unknown>).b).toBe(2);
	});

	test("creates intermediate objects", () => {
		const obj: Record<string, unknown> = {};
		setNestedProp(obj, "a.b.c", "deep");
		expect(
			((obj.a as Record<string, unknown>).b as Record<string, unknown>).c,
		).toBe("deep");
	});
});

describe("getNestedProp", () => {
	test("gets top-level property", () => {
		expect(getNestedProp({ a: 1 }, "a")).toBe(1);
	});

	test("gets nested property", () => {
		expect(getNestedProp({ a: { b: 42 } }, "a.b")).toBe(42);
	});

	test("returns undefined for missing path", () => {
		expect(getNestedProp({ a: 1 }, "b")).toBeUndefined();
		expect(getNestedProp({ a: 1 }, "a.b")).toBeUndefined();
	});
});
