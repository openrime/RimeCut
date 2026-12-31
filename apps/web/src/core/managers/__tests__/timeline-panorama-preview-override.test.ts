import { describe, expect, test } from "bun:test";
import type { EditorCore } from "../../index";
import {
	TimelineManager,
	type PanoramaPreviewOverride,
} from "../timeline-manager";

const elementId = "panorama-element";

// The override methods do not read editor state, but they live on the real
// manager so the lifecycle below is the one the preview panel drives.
const createTimeline = () =>
	new TimelineManager(Object.create(null) as EditorCore);

const show = (timeline: TimelineManager, updates: PanoramaPreviewOverride) =>
	timeline.setPanoramaPreviewOverride({ elementId, updates });

test("Worker inspection is ephemeral, element-scoped and cannot overwrite camera edits", () => {
	const timeline = createTimeline();
	show(timeline, { fov: 1.2 });
	const release = timeline.holdPanoramaInspection(elementId, "edges");
	const next = timeline.holdPanoramaInspection(elementId, "source");
	release();
	expect(timeline.getWorkerPanoramaPreviewOverrides().get(elementId)).toEqual({
		fov: 1.2,
		inspection: "source",
	});
	expect(timeline.getPanoramaPreviewOverrides().get(elementId)).toEqual({
		fov: 1.2,
	});
	next();
	expect(timeline.getWorkerPanoramaPreviewOverrides().get(elementId)).toEqual({
		fov: 1.2,
	});
	timeline.holdPanoramaInspection(elementId, "source");
	timeline.clearAllPanoramaPreviewOverrides();
	expect(timeline.getWorkerPanoramaPreviewOverrides().size).toBe(0);
	expect(timeline.getVersion({ includePanoramaPreview: false })).toBe(0);
});

describe("panorama preview override lifecycle", () => {
	test("camera samples notify preview subscribers without retiring scene content", () => {
		const timeline = createTimeline();
		let notifications = 0;
		timeline.subscribe(() => notifications++);
		const sceneVersion = () =>
			timeline.getVersion({ includePanoramaPreview: false });
		for (const update of [
			() => show(timeline, { pan: 45, tilt: 5, roll: 2, fov: 90 }),
			() => timeline.clearPanoramaPosePreview({ elementId }),
			() => timeline.clearPanoramaPreviewOverride({ elementId }),
			() => show(timeline, { fov: 70, distortion: 0.5 }),
			() => timeline.clearAllPanoramaPreviewOverrides(),
		]) {
			const previous = timeline.getVersion();
			update();
			expect(timeline.getVersion()).toBe(previous + 1);
			expect(sceneVersion()).toBe(0);
		}
		expect(notifications).toBe(5);
		timeline.forceNotify();
		expect(sceneVersion()).toBe(1);
	});

	test("cancelling a pose gesture preserves a concurrent FOV preview", () => {
		const timeline = createTimeline();
		show(timeline, { pan: 0.4, tilt: -0.2, roll: 0.1 });
		show(timeline, { fov: 1.35 });

		// panorama-handles cancelGesture(): drop only the gesture's pose axes.
		timeline.clearPanoramaPosePreview({ elementId });

		expect(timeline.getPanoramaPreviewOverride({ elementId })).toEqual({
			fov: 1.35,
		});
	});

	test("generic clear removes every overridden axis", () => {
		const timeline = createTimeline();
		show(timeline, { pan: 0.4, tilt: -0.2, roll: 0.1 });
		show(timeline, { fov: 1.35 });

		// Selection/session changes and the movement handoff still discard the
		// whole element entry.
		timeline.clearPanoramaPreviewOverride({ elementId });

		expect(timeline.getPanoramaPreviewOverride({ elementId })).toBeNull();
		expect(timeline.getPanoramaPreviewOverrides().size).toBe(0);
	});

	test("clear-all used by selection/session changes drops every element's axes", () => {
		const timeline = createTimeline();
		show(timeline, { pan: 0.4, tilt: -0.2, roll: 0.1 });
		show(timeline, { fov: 1.35 });
		timeline.setPanoramaPreviewOverride({
			elementId: "other-panorama-element",
			updates: { fov: 1.2 },
		});

		timeline.clearAllPanoramaPreviewOverrides();

		expect(timeline.getPanoramaPreviewOverrides().size).toBe(0);
	});

	test("axis-scoped clear removes only requested axes and drops empty entries", () => {
		const timeline = createTimeline();
		show(timeline, { pan: 0.4, fov: 1.35 });

		timeline.clearPanoramaPreviewOverride({ elementId, axes: ["fov"] });
		expect(timeline.getPanoramaPreviewOverride({ elementId })).toEqual({
			pan: 0.4,
		});

		timeline.clearPanoramaPreviewOverride({ elementId, axes: ["pan"] });
		expect(timeline.getPanoramaPreviewOverride({ elementId })).toBeNull();
	});
});
