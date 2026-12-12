import { describe, expect, test } from "bun:test";
import { transformProjectV31ToV32 } from "../transformers/v31-to-v32";

type PanoramaProject = {
	scenes: Array<{
		tracks: {
			main: {
				elements: Array<{ params: Record<string, unknown> }>;
			};
		};
	}>;
};

function getStitchMode(project: unknown): unknown {
	return (project as PanoramaProject).scenes[0].tracks.main.elements[0].params[
		"panorama.stitchMode"
	];
}

describe("V31 to V32 panorama migration", () => {
	test("maps legacy Control Points to Adaptive in all video elements", () => {
		const result = transformProjectV31ToV32({
			project: {
				id: "project-1",
				version: 31,
				scenes: [
					{
						tracks: {
							main: {
								elements: [
									{ params: { "panorama.stitchMode": "controlpts-logical" } },
								],
							},
						},
					},
				],
			},
		});
		expect(result.skipped).toBe(false);
		expect(getStitchMode(result.project)).toBe("adaptive");
		expect(result.project.version).toBe(32);
	});

	test("preserves Direct and unknown values", () => {
		const project = {
			id: "project-1",
			version: 31,
			scenes: [
				{
					tracks: {
						main: {
							elements: [{ params: { "panorama.stitchMode": "direct" } }],
						},
					},
				},
			],
		};
		const result = transformProjectV31ToV32({ project });
		expect(getStitchMode(result.project)).toBe("direct");
	});
});
