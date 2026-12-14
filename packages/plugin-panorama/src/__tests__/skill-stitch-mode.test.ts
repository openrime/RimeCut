import { afterEach, expect, test } from "bun:test";
import type { PluginToolHost } from "@rimecut/api";
import { panoramaSkill } from "../skill";
import { setAvailableStitchModes } from "../stitch-mode-availability";

afterEach(() => setAvailableStitchModes(["direct"]));

test("stitch tool accepts available feature-point mode, preserves params and rejects unavailable modes", async () => {
	const updates: Parameters<PluginToolHost["updateElements"]>[0][] = [];
	let pauses = 0;
	const host: PluginToolHost = {
		getOutputAspect: () => 16 / 9,
		resolveElement: () => ({
			element: { id: "clip", params: { "panorama.fov": 100 } },
			track: { id: "main" },
		}),
		pausePlayback: () => {
			pauses++;
			return true;
		},
		getIsPlaying: () => true,
		getMediaAsset: () => null,
		applyMovementPreset: async () => {
			throw new Error("Unexpected movement action");
		},
		updateElements: (value) => {
			updates.push(value);
		},
	};
	const tool = panoramaSkill.toolFactories?.find(
		(tool) => tool.name === "set_panorama_params",
	);
	if (!tool) throw new Error("Missing panorama parameter tool");
	setAvailableStitchModes(["direct", "nn-features"]);
	expect(
		(await tool.execute({ elementId: "clip", stitchMode: "nn-features" }, host))
			.success,
	).toBe(true);
	expect(updates[0]?.updates[0]?.patch.params).toEqual({
		"panorama.fov": 100,
		"panorama.stitchMode": "nn-features",
	});
	setAvailableStitchModes(["direct"]);
	for (const mode of [
		"nn-features",
		"intelligent-temporal-c",
		"intelligent-temporal-a1",
		"intelligent-static-ema",
		"intelligent-temporal",
		"intelligent",
		"surf-features",
		"adaptive",
		"unknown",
	]) {
		expect(
			(await tool.execute({ elementId: "clip", stitchMode: mode }, host))
				.success,
		).toBe(false);
	}
	expect(updates).toHaveLength(1);
	expect(pauses).toBe(1);
});
