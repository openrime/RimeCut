import { describe, expect, test } from "bun:test";
import {
	parseTimelineEditCommand,
	type TimelineEditCommand,
} from "../src/headless/timeline-command";
import { trimScenePayload } from "../src/headless/host";

interface TestElement {
	id: string;
	startTime: number;
}

interface TestTrack {
	id: string;
	elements: TestElement[];
}

interface TestScene {
	tracks: {
		main: TestTrack;
		overlay: TestTrack[];
	};
}

function clip(id: string, startTime: number, duration = 100) {
	return {
		type: "video",
		id,
		name: id,
		startTime,
		duration,
		trimStart: 0,
		trimEnd: 0,
		params: {},
		mediaId: `media-${id}`,
		sourceDuration: 1_000,
	};
}

function documentWithTracks(): Record<string, unknown> {
	return {
		scenes: [
			{
				sceneId: "scene-main",
				payload: {
					scenePayload: {
						id: "scene-main",
						tracks: {
							overlay: [
								{
									type: "video",
									id: "track-video-2",
									name: "Overlay",
									hidden: false,
									elements: [],
								},
							],
							main: {
								type: "video",
								id: "track-video-1",
								name: "Main",
								hidden: false,
								elements: [clip("target", 100), clip("later", 200)],
							},
							audio: [],
						},
					},
				},
			},
		],
	};
}

function moveCommand({
	toTrackId = "track-video-1",
	startTime,
	ripplePolicy,
}: {
	toTrackId?: string;
	startTime: number;
	ripplePolicy?: "close" | "leave";
}): TimelineEditCommand {
	const parsed = parseTimelineEditCommand({
		kind: "timeline.move",
		commandId: "move-ripple",
		expectedRevision: 1,
		sceneId: "scene-main",
		payload: {
			payloadVersion: 1,
			elementId: "target",
			toTrackId,
			startTime,
			...(ripplePolicy === undefined ? {} : { ripplePolicy }),
		},
	});
	if (!parsed) throw new Error("move fixture must parse");
	return parsed;
}

function appliedScene(command: TimelineEditCommand): TestScene {
	const outcome = trimScenePayload(documentWithTracks(), command);
	if (outcome.status !== "applied") throw new Error(outcome.detail);
	const scene = outcome.scenePayload as unknown as TestScene;
	return scene;
}

function elementStart(
	scene: TestScene,
	trackId: string,
	elementId: string,
): number | undefined {
	const track =
		scene.tracks.main.id === trackId
			? scene.tracks.main
			: scene.tracks.overlay.find((entry) => entry.id === trackId);
	return track?.elements.find((entry) => entry.id === elementId)?.startTime;
}

describe("timeline.move close ripple", () => {
	test("same-track earlier move closes the freed gap for later entries", () => {
		const scene = appliedScene(
			moveCommand({ startTime: 0, ripplePolicy: "close" }),
		);
		expect(elementStart(scene, "track-video-1", "target")).toBe(0);
		expect(elementStart(scene, "track-video-1", "later")).toBe(100);
	});

	test("same-track later move does not shift entries", () => {
		const scene = appliedScene(
			moveCommand({ startTime: 300, ripplePolicy: "close" }),
		);
		expect(elementStart(scene, "track-video-1", "later")).toBe(200);
	});

	test("cross-track close move does not ripple its original track", () => {
		const scene = appliedScene(
			moveCommand({
				toTrackId: "track-video-2",
				startTime: 0,
				ripplePolicy: "close",
			}),
		);
		expect(elementStart(scene, "track-video-1", "later")).toBe(200);
		expect(elementStart(scene, "track-video-2", "target")).toBe(0);
	});

	for (const ripplePolicy of [undefined, "leave"] as const) {
		test(`${ripplePolicy ?? "omitted"} policy keeps the freed gap`, () => {
			const scene = appliedScene(moveCommand({ startTime: 0, ripplePolicy }));
			expect(elementStart(scene, "track-video-1", "later")).toBe(200);
		});
	}

	test("strict parser rejects null and unknown move ripple policies", () => {
		const command = {
			kind: "timeline.move",
			commandId: "invalid-policy",
			expectedRevision: 1,
			sceneId: "scene-main",
			payload: {
				payloadVersion: 1,
				elementId: "target",
				toTrackId: "track-video-1",
			},
		};
		expect(
			parseTimelineEditCommand({
				...command,
				payload: { ...command.payload, ripplePolicy: null },
			}),
		).toBeNull();
		expect(
			parseTimelineEditCommand({
				...command,
				payload: { ...command.payload, ripplePolicy: "compress" },
			}),
		).toBeNull();
	});
});

test("graphic tracks accept sticker and gauge moves without discarding extension fields", () => {
	for (const type of ["sticker", "gauge"]) {
		const document = documentWithTracks();
		const scene = (
			document as {
				scenes: Array<{
					payload: {
						scenePayload: {
							tracks: {
								main: {
									type: string;
									elements: Array<Record<string, unknown>>;
								};
							};
						};
					};
				}>;
			}
		).scenes[0].payload.scenePayload;
		scene.tracks.main.type = "graphic";
		const target = scene.tracks.main.elements.find(
			(entry) => entry.id === "target",
		);
		if (!target) throw new Error("target missing");
		Object.assign(target, {
			type,
			extension: { vendor: "fixture", points: [1, 2] },
		});
		const outcome = trimScenePayload(document, moveCommand({ startTime: 0 }));
		expect(outcome.status).toBe("applied");
		if (outcome.status !== "applied") continue;
		const moved = (
			outcome.scenePayload as unknown as TestScene
		).tracks.main.elements.find((entry) => entry.id === "target");
		expect(moved).toMatchObject({
			type,
			extension: { vendor: "fixture", points: [1, 2] },
		});
	}
});

test("untrusted invalid move ripple policy rejects without changing the document", () => {
	for (const ripplePolicy of [null, "compress"]) {
		const document = documentWithTracks();
		const before = structuredClone(document);
		const command = moveCommand({ startTime: 0 });
		Object.assign(command.payload, { ripplePolicy });
		expect(trimScenePayload(document, command).status).toBe("rejected");
		expect(document).toEqual(before);
	}
});
