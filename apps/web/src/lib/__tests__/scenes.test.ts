import { describe, expect, test } from "bun:test";
import {
	buildDefaultScene,
	canDeleteScene,
	ensureMainScene,
	findCurrentScene,
	getFallbackSceneAfterDelete,
	getMainScene,
	getOrderedScenes,
	getProjectDurationFromScenes,
	normalizeSceneOrders,
	reorderScenes,
	repairDuplicateMainScenes,
	updateSceneInArray,
} from "@/lib/scenes";
import {
	scene,
	sceneWithTracks,
	videoElement,
	mt,
	ticks,
	ZERO,
} from "@/test-utils/factories";

function mainScene(id: string, order = 0) {
	return scene({ id, name: `Main ${id}`, isMain: true, order });
}

function auxScene(id: string, order = 1) {
	return scene({ id, name: `Aux ${id}`, isMain: false, order });
}

describe("getMainScene", () => {
	test("returns the main scene", () => {
		const scenes = [auxScene("a"), mainScene("b"), auxScene("c")];
		expect(getMainScene({ scenes })?.id).toBe("b");
	});

	test("returns null when no main scene", () => {
		const scenes = [auxScene("a"), auxScene("b")];
		expect(getMainScene({ scenes })).toBeNull();
	});

	test("returns null for empty array", () => {
		expect(getMainScene({ scenes: [] })).toBeNull();
	});
});

describe("ensureMainScene", () => {
	test("adds main scene when none exists", () => {
		const scenes = [auxScene("a")];
		const result = ensureMainScene({ scenes });
		expect(result.length).toBe(2);
		expect(result[0].isMain).toBe(true);
		expect(result[0].name).toBe("Main scene");
	});

	test("returns unchanged when main exists", () => {
		const scenes = [mainScene("a"), auxScene("b")];
		const result = ensureMainScene({ scenes });
		expect(result).toBe(scenes);
	});
});

describe("buildDefaultScene", () => {
	test("creates a valid scene structure", () => {
		const s = buildDefaultScene({ name: "Test", isMain: true, order: 3 });
		expect(s.name).toBe("Test");
		expect(s.isMain).toBe(true);
		expect(s.order).toBe(3);
		expect(s.id).toBeTruthy();
		expect(s.tracks.main.type).toBe("video");
		expect(s.tracks.main.elements).toEqual([]);
		expect(s.tracks.overlay).toEqual([]);
		expect(s.tracks.audio).toEqual([]);
		expect(s.bookmarks).toEqual([]);
	});

	test("generates unique IDs", () => {
		const a = buildDefaultScene({ name: "A", isMain: false });
		const b = buildDefaultScene({ name: "B", isMain: false });
		expect(a.id).not.toBe(b.id);
		expect(a.tracks.main.id).not.toBe(b.tracks.main.id);
	});
});

describe("canDeleteScene", () => {
	test("prevents deleting main scene", () => {
		const s = mainScene("a");
		const result = canDeleteScene({ scene: s });
		expect(result.canDelete).toBe(false);
		expect(result.reason).toContain("main");
	});

	test("allows deleting non-main scene", () => {
		const s = auxScene("a");
		const result = canDeleteScene({ scene: s });
		expect(result.canDelete).toBe(true);
	});
});

describe("repairDuplicateMainScenes", () => {
	test("keeps first main, demotes rest", () => {
		const scenes = [
			scene({ id: "a", isMain: true, order: 0 }),
			scene({ id: "b", isMain: true, order: 1 }),
			scene({ id: "c", isMain: true, order: 2 }),
		];
		const result = repairDuplicateMainScenes({ scenes });
		expect(result[0].isMain).toBe(true);
		expect(result[1].isMain).toBe(false);
		expect(result[2].isMain).toBe(false);
	});

	test("no-op when single main", () => {
		const scenes = [mainScene("a"), auxScene("b")];
		const result = repairDuplicateMainScenes({ scenes });
		expect(result[0].isMain).toBe(true);
		expect(result[1].isMain).toBe(false);
	});

	test("no-op when no main", () => {
		const scenes = [auxScene("a"), auxScene("b")];
		const result = repairDuplicateMainScenes({ scenes });
		expect(result.every((s) => !s.isMain)).toBe(true);
	});
});

describe("getFallbackSceneAfterDelete", () => {
	test("returns current scene if not the deleted one", () => {
		const scenes = [mainScene("a"), auxScene("b")];
		const result = getFallbackSceneAfterDelete({
			scenes,
			deletedSceneId: "b",
			currentSceneId: "a",
		});
		expect(result?.id).toBe("a");
	});

	test("returns main scene if current is deleted", () => {
		const scenes = [mainScene("a"), auxScene("b")];
		const result = getFallbackSceneAfterDelete({
			scenes,
			deletedSceneId: "b",
			currentSceneId: "b",
		});
		expect(result?.id).toBe("a");
	});

	test("returns null if current not found", () => {
		const result = getFallbackSceneAfterDelete({
			scenes: [mainScene("a")],
			deletedSceneId: "b",
			currentSceneId: "nonexistent",
		});
		expect(result).toBeNull();
	});
});

describe("findCurrentScene", () => {
	test("finds by ID", () => {
		const scenes = [mainScene("a"), auxScene("b")];
		expect(findCurrentScene({ scenes, currentSceneId: "b" })?.id).toBe("b");
	});

	test("falls back to main scene", () => {
		const scenes = [mainScene("a"), auxScene("b")];
		expect(
			findCurrentScene({ scenes, currentSceneId: "nonexistent" })?.id,
		).toBe("a");
	});

	test("falls back to first scene", () => {
		const scenes = [auxScene("x"), auxScene("y")];
		expect(
			findCurrentScene({ scenes, currentSceneId: "nonexistent" })?.id,
		).toBe("x");
	});

	test("returns null for empty array", () => {
		expect(
			findCurrentScene({ scenes: [], currentSceneId: "a" }),
		).toBeNull();
	});
});

describe("getProjectDurationFromScenes", () => {
	test("returns zero for empty scenes", () => {
		expect(getProjectDurationFromScenes({ scenes: [] })).toBe(ZERO);
	});

	test("returns zero for scene with no elements", () => {
		expect(
			getProjectDurationFromScenes({ scenes: [mainScene("a")] }),
		).toBe(ZERO);
	});

	test("calculates duration from main scene elements", () => {
		const vid = videoElement({
			startTime: mt(1),
			duration: mt(5),
		});
		const s = sceneWithTracks({ mainElements: [vid] });
		const duration = getProjectDurationFromScenes({ scenes: [s] });
		expect(duration).toBe(ticks(mt(1) + mt(5)));
	});
});

describe("updateSceneInArray", () => {
	test("updates matching scene", () => {
		const scenes = [mainScene("a"), auxScene("b")];
		const result = updateSceneInArray({
			scenes,
			sceneId: "b",
			updates: { name: "Updated" },
		});
		expect(result[1].name).toBe("Updated");
		expect(result[0].name).toBe(scenes[0].name);
	});

	test("returns unchanged array when ID not found", () => {
		const scenes = [mainScene("a")];
		const result = updateSceneInArray({
			scenes,
			sceneId: "nonexistent",
			updates: { name: "Updated" },
		});
		expect(result[0].name).toBe(scenes[0].name);
	});
});

describe("getOrderedScenes", () => {
	test("sorts by order field", () => {
		const scenes = [
			scene({ id: "c", order: 2 }),
			scene({ id: "a", order: 0 }),
			scene({ id: "b", order: 1 }),
		];
		const ordered = getOrderedScenes({ scenes });
		expect(ordered.map((s) => s.id)).toEqual(["a", "b", "c"]);
	});

	test("handles undefined order as 0", () => {
		const scenes = [
			scene({ id: "b", order: 1 }),
			scene({ id: "a", order: undefined }),
		];
		const ordered = getOrderedScenes({ scenes });
		expect(ordered[0].id).toBe("a");
	});

	test("does not mutate original array", () => {
		const scenes = [scene({ id: "b", order: 1 }), scene({ id: "a", order: 0 })];
		getOrderedScenes({ scenes });
		expect(scenes[0].id).toBe("b");
	});
});

describe("reorderScenes", () => {
	test("moves scene and renumbers", () => {
		const scenes = [
			scene({ id: "a", order: 0 }),
			scene({ id: "b", order: 1 }),
			scene({ id: "c", order: 2 }),
		];
		const result = reorderScenes({ scenes, fromIndex: 0, toIndex: 2 });
		expect(result.map((s) => s.id)).toEqual(["b", "c", "a"]);
		expect(result.map((s) => s.order)).toEqual([0, 1, 2]);
	});

	test("returns unchanged on invalid fromIndex", () => {
		const scenes = [scene({ id: "a", order: 0 })];
		const result = reorderScenes({ scenes, fromIndex: 5, toIndex: 0 });
		expect(result).toBe(scenes);
	});
});

describe("normalizeSceneOrders", () => {
	test("fills gaps in order numbers", () => {
		const scenes = [
			scene({ id: "a", order: 5 }),
			scene({ id: "b", order: 10 }),
			scene({ id: "c", order: 20 }),
		];
		const result = normalizeSceneOrders({ scenes });
		expect(result.map((s) => s.order)).toEqual([0, 1, 2]);
	});

	test("preserves relative order", () => {
		const scenes = [
			scene({ id: "b", order: 10 }),
			scene({ id: "a", order: 5 }),
		];
		const result = normalizeSceneOrders({ scenes });
		expect(result.map((s) => s.id)).toEqual(["a", "b"]);
		expect(result.map((s) => s.order)).toEqual([0, 1]);
	});
});
