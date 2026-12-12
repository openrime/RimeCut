import { evaluateMovement, sphereCameraMetrics } from "rimecut-wasm";
import { expect, test } from "bun:test";
import type { PluginToolHost } from "@rimecut/api";
import { panoramaMovementSkill } from "../movement-skill";
import { panoramaMovementPresets } from "../movement-presets";
import { panoramaSkill } from "../skill";
import { PANORAMA_PRESETS } from "../constants";

test("movement skill applies the canonical preset through the host action", async () => {
	const calls: Parameters<PluginToolHost["applyMovementPreset"]>[0][] = [];
	const host: PluginToolHost = {
		getOutputAspect: () => 16 / 9,
		async updateElements() {},
		resolveElement: () => ({
			element: { id: "clip-1", params: {} },
			track: { id: "track-1" },
		}),
		async applyMovementPreset(input) {
			calls.push(input);
			return {
				id: "movement-1",
				presetId: input.preset.id,
				label: input.preset.label,
				startTime: input.startTime,
				duration: input.preset.duration,
				curveStart: 0,
				curveEnd: 1,
				channels: input.preset.channels,
				params: input.preset.params,
			};
		},
		getMediaAsset: () => null,
		getIsPlaying: () => true,
		pausePlayback: () => true,
	};
	const tool = panoramaMovementSkill.toolFactories?.[0];
	if (!tool) throw new Error("Expected movement tool factory");

	const result = await tool.execute(
		{
			elementId: "clip-1",
			presetId: "panorama.double-orbit",
			startTimeSeconds: 1.5,
		},
		host,
	);

	expect(result.success).toBe(true);
	expect(result.undoable).toBe(true);
	expect(calls).toHaveLength(1);
	expect(calls[0]?.trackId).toBe("track-1");
	expect(calls[0]?.elementId).toBe("clip-1");
	expect(calls[0]?.preset.id).toBe("panorama.double-orbit");
	expect(calls[0]?.startTime).toBe(180_000);
});

test("planet movement starts from its canonical camera model", () => {
	const preset = panoramaMovementPresets.find(
		(candidate) => candidate.id === "panorama.planet-reveal",
	);
	expect(preset?.params).toEqual({ "panorama.mode": "little-planet" });
	expect(preset?.channels["panorama.fov"]?.[0]?.value).toBe(
		PANORAMA_PRESETS["little-planet"].fov,
	);
	expect(preset?.channels["panorama.distortion"]?.[0]?.value).toBe(1);
	expect(preset?.channels["panorama.tilt"]?.[0]?.value).toBe(90);
});

test("panorama write tools wait for commit and propagate rejection", async () => {
	for (const name of ["set_panorama_mode", "set_panorama_params"]) {
		const tool = panoramaSkill.toolFactories?.find(
			(factory) => factory.name === name,
		);
		if (!tool) throw new Error(`Missing ${name}`);
		expect(tool.hostUndoable).toBe(true);
		let release!: () => void;
		let committed = false;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const host: PluginToolHost = {
			getOutputAspect: () => 16 / 9,
			async updateElements() {
				await gate;
				committed = true;
			},
			resolveElement: () => ({
				element: { id: "clip", params: {} },
				track: { id: "track" },
			}),
			async applyMovementPreset() {
				throw new Error("Unused");
			},
			getMediaAsset: () => null,
			getIsPlaying: () => false,
			pausePlayback: () => false,
		};
		let settled = false;
		const args =
			name === "set_panorama_mode"
				? { elementId: "clip", mode: "little-planet" }
				: { elementId: "clip", fov: 120 };
		const work = tool.execute(args, host).then((result) => {
			settled = true;
			return result;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		release();
		expect((await work).success).toBe(true);
		expect(committed).toBe(true);
		host.updateElements = async () => {
			throw new Error("Async commit rejected");
		};
		await expect(tool.execute(args, host)).rejects.toThrow(
			"Async commit rejected",
		);
	}
});

test("reveal and retreat evaluate reversible authored H/e and end on the wide preset", () => {
	const reveal = panoramaMovementPresets.find(
		(p) => p.id === "panorama.planet-reveal",
	);
	const retreat = panoramaMovementPresets.find(
		(p) => p.id === "panorama.planet-retreat",
	);
	if (!reveal || !retreat) throw new Error("Missing lens presets");
	const sample = (preset: typeof reveal, t: number, path: string) =>
		evaluateMovement({
			movements: [
				{
					id: "review",
					presetId: preset.id,
					label: preset.label,
					duration: preset.duration,
					startTime: 0,
					curveStart: 0,
					curveEnd: 1,
					channels: preset.channels,
					params: preset.params ?? {},
				},
			],
			propertyPath: path,
			localTime: Math.round(preset.duration * t),
		});
	expect(sample(reveal, 0, "panorama.fov")).toBe(
		PANORAMA_PRESETS["little-planet"].fov,
	);
	expect(sample(reveal, 1, "panorama.fov")).toBe(PANORAMA_PRESETS.wide.fov);
	expect(sample(reveal, 1, "panorama.distortion")).toBe(
		PANORAMA_PRESETS.wide.distortion,
	);
	for (let i = 0; i <= 100; i++)
		for (const path of ["panorama.fov", "panorama.distortion"]) {
			const value = sample(reveal, i / 100, path);
			// Existing Bézier inversion has ~1e-7 parameter resolution; the
			// calibrated H channel span amplifies it, well below one display unit.
			expect(
				Math.abs((value ?? NaN) - (sample(retreat, 1 - i / 100, path) ?? NaN)),
			).toBeLessThan(1e-4);
			const h = sample(reveal, i / 100, "panorama.fov") ?? NaN,
				e = sample(reveal, i / 100, "panorama.distortion") ?? NaN;
			for (const aspect of [9 / 16, 1, 16 / 9])
				expect(() => sphereCameraMetrics(h, e, aspect)).not.toThrow();
		}
});

test("new H/e edits use output aspect while saved out-of-range pose edits remain lossless", async () => {
	const tool = panoramaSkill.toolFactories?.find(
		(t) => t.name === "set_panorama_params",
	);
	if (!tool) throw Error("Missing camera tool");
	let aspect = 16 / 9,
		writes = 0;
	const host: PluginToolHost = {
		getOutputAspect: () => aspect,
		resolveElement: () => ({
			element: {
				id: "clip",
				params: {
					"panorama.mode": "little-planet",
					"panorama.fov": 350,
					"panorama.distortion": 1,
				},
			},
			track: { id: "track" },
		}),
		async updateElements() {
			writes++;
		},
		async applyMovementPreset() {
			throw Error("Unused");
		},
		getMediaAsset: () => null,
		getIsPlaying: () => false,
		pausePlayback: () => false,
	};
	expect(
		(await tool.execute({ elementId: "clip", fov: 359 }, host)).success,
	).toBe(false);
	expect(writes).toBe(0);
	expect(
		(await tool.execute({ elementId: "clip", pan: 20 }, host)).success,
	).toBe(true);
	expect(
		(await tool.execute({ elementId: "clip", fov: 300 }, host)).success,
	).toBe(true);
	aspect = 9 / 16;
	expect(
		(await tool.execute({ elementId: "clip", fov: 300 }, host)).success,
	).toBe(false);
	expect(writes).toBe(2);
});
