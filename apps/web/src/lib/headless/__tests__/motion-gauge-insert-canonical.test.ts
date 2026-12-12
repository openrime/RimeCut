import { expect, test } from "bun:test";
import { executeTimelineEditJson } from "rimecut-wasm";
import {
	createInMemoryEngine,
	type EditOutcome,
	type ProjectDocument,
} from "@rimecut/api/headless/host";
import type { EditorCore } from "@/core";
import { CommandManager } from "@/core/managers/commands";
import { createHeadlessProjectAdapter } from "@/core/managers/headless-project-adapter";
import { ScenesManager } from "@/core/managers/scenes-manager";
import { SelectionManager } from "@/core/managers/selection-manager";
import { TimelineManager } from "@/core/managers/timeline-manager";
import type { OverlayTrack } from "@/lib/timeline";
import { buildGaugeElement } from "@/lib/timeline/element-utils";
import {
	sceneWithTracks,
	ticks,
	videoElement,
	videoTrack,
} from "@/test-utils/factories";
import seed from "../../../../../../packages/api/__tests__/fixtures/timeline-edit-conformance.golden.json";

async function openFixture(overlay: OverlayTrack[] = []) {
	const source = videoElement({
		id: "source-video",
		mediaId: "source-media",
		startTime: ticks(10),
		duration: ticks(100),
		sourceDuration: ticks(240),
		trimStart: ticks(20),
		trimEnd: ticks(20),
		retime: { rate: 2, maintainPitch: false },
		hidden: false,
		isSourceAudioEnabled: true,
		params: { opacity: 0.6, "panorama.pan": 23 },
		effects: [
			{
				id: "source-effect",
				type: "brightness",
				enabled: true,
				params: { amount: 0.3 },
			},
		],
	});
	const template = structuredClone(seed.seed) as unknown as ProjectDocument;
	const initial = sceneWithTracks({
		mainElements: [source],
		overlayTracks: overlay,
		overrides: { id: template.scenes[0].sceneId },
	});
	const document: ProjectDocument = {
		...template,
		currentSceneId: initial.id,
		scenes: [
			{
				...template.scenes[0],
				payload: {
					...seed.seed.scenes[0].payload,
					scenePayload: JSON.parse(JSON.stringify(initial)),
				},
			},
		],
	};
	const session = await createInMemoryEngine({
		editExecutor: async (draft, command) =>
			JSON.parse(
				executeTimelineEditJson(JSON.stringify(draft), JSON.stringify(command)),
			) as EditOutcome,
	}).openSession({ document });
	const adapter = createHeadlessProjectAdapter(session);
	const editor = Object.create(null) as EditorCore;
	Object.assign(editor, {
		getHeadlessSession: () => session,
		project: {
			getActive: () => ({ metadata: { id: document.projectId } }),
			getActiveOrNull: () => ({ metadata: { id: document.projectId } }),
		},
		save: { markDirty: () => undefined },
		media: { getAssets: () => [] },
	});
	Object.assign(editor, {
		scenes: new ScenesManager(editor),
		selection: new SelectionManager(editor),
		command: new CommandManager(editor),
		timeline: new TimelineManager(editor),
	});
	editor.scenes.initializeScenes({
		scenes: [structuredClone(initial)],
		currentSceneId: initial.id,
	});
	editor.scenes.attachHeadlessSession(adapter);
	return {
		editor,
		session,
		source,
		active: () => editor.scenes.getActiveScene(),
		dispose: async () => {
			editor.scenes.attachHeadlessSession(null);
			await session.dispose();
		},
	};
}

async function insertGauge(
	editor: EditorCore,
	gaugeId: string,
	startTime: number,
	sourceElementId?: string,
) {
	await editor.timeline.insertElement({
		element: buildGaugeElement({
			gaugeId,
			startTime: ticks(startTime),
			sourceElementId,
		}),
		placement: { mode: "auto" },
	});
	const selected = editor.selection.getSelectedElements();
	expect(selected).toHaveLength(1);
	const [reference] = selected;
	const [resolved] = editor.timeline.getElementsWithTracks({
		elements: selected,
	});
	if (!reference || resolved?.element.type !== "gauge") {
		throw new Error("Inserted gauge must exist and be selected");
	}
	expect(resolved.element.gaugeId).toBe(gaugeId);
	expect(resolved.element.startTime).toBe(ticks(startTime));
	return { gauge: resolved.element, reference };
}

for (const gaugeId of ["motion-attitude", "motion-relative"]) {
	test(`real Rust WASM ${gaugeId} rebinds on delete/re-add without changing the source video`, async () => {
		const f = await openFixture();
		try {
			// The binding is authored by insertion, not supplied by the test or renderer.
			const first = await insertGauge(f.editor, gaugeId, 11);
			expect(first.gauge.sourceElementId).toBe(f.source.id);
			expect(first.gauge.mediaId).toBe(f.source.mediaId);
			const afterFirst = await f.session.snapshot();
			expect(f.editor.command.historyLength).toBe(1);

			await f.editor.timeline.deleteElements({ elements: [first.reference] });
			expect(f.editor.selection.getSelectedElements()).toEqual([]);
			expect(
				f.editor.timeline.getElementsWithTracks({
					elements: [first.reference],
				}),
			).toEqual([]);
			expect(f.active().tracks.main.elements).toEqual([f.source]);
			const afterDelete = await f.session.snapshot();

			await f.editor.command.undo();
			expect((await f.session.snapshot()).scenes).toEqual(afterFirst.scenes);
			expect(f.editor.selection.getSelectedElements()).toEqual([
				first.reference,
			]);
			await f.editor.command.redo();
			expect((await f.session.snapshot()).scenes).toEqual(afterDelete.scenes);
			expect(f.editor.selection.getSelectedElements()).toEqual([]);

			const replacement = await insertGauge(f.editor, gaugeId, 11);
			expect(replacement.gauge.id).not.toBe(first.gauge.id);
			expect(replacement.gauge.sourceElementId).toBe(f.source.id);
			expect(replacement.gauge.mediaId).toBe(f.source.mediaId);
			// WASM serializes scene state; compare the complete source value.
			expect(f.active().tracks.main.elements).toEqual([f.source]);
			const afterReplacement = await f.session.snapshot();

			await f.editor.command.undo();
			expect((await f.session.snapshot()).scenes).toEqual(afterDelete.scenes);
			expect(f.editor.selection.getSelectedElements()).toEqual([]);
			await f.editor.command.redo();
			expect((await f.session.snapshot()).scenes).toEqual(
				afterReplacement.scenes,
			);
			expect(f.editor.selection.getSelectedElements()).toEqual([
				replacement.reference,
			]);
			await f.editor.command.undo();

			const explicit = await insertGauge(
				f.editor,
				gaugeId,
				11,
				"explicit-source",
			);
			expect(explicit.gauge.sourceElementId).toBe("explicit-source");
			expect(explicit.gauge.mediaId).toBeUndefined();
			await f.editor.command.undo();
			expect((await f.session.snapshot()).scenes).toEqual(afterDelete.scenes);
			expect(f.active().tracks.main.elements).toEqual([f.source]);
		} finally {
			await f.dispose();
		}
	});

	test(`real Rust WASM ${gaugeId} uses a half-open source range and excludes hidden tracks and clips`, async () => {
		const f = await openFixture();
		try {
			const before = await f.session.snapshot();
			for (const [time, covered] of [
				[9, false],
				[10, true],
				[109, true],
				[110, false],
			] as const) {
				const { gauge } = await insertGauge(f.editor, gaugeId, time);
				expect(gauge.sourceElementId).toBe(covered ? f.source.id : undefined);
				expect(gauge.mediaId).toBe(covered ? f.source.mediaId : undefined);
				expect(f.active().tracks.main.elements).toEqual([f.source]);
				await f.editor.command.undo();
				expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
			}

			const trackId = f.active().tracks.main.id;
			await f.editor.timeline.toggleTrackVisibility({ trackId });
			expect(f.active().tracks.main.hidden).toBe(true);
			const hiddenTrack = await f.session.snapshot();
			const onHiddenTrack = await insertGauge(f.editor, gaugeId, 11);
			expect(onHiddenTrack.gauge.sourceElementId).toBeUndefined();
			expect(onHiddenTrack.gauge.mediaId).toBeUndefined();
			expect(f.active().tracks.main.elements).toEqual([f.source]);
			await f.editor.command.undo();
			expect((await f.session.snapshot()).scenes).toEqual(hiddenTrack.scenes);
			await f.editor.command.undo();
			expect((await f.session.snapshot()).scenes).toEqual(before.scenes);

			await f.editor.timeline.toggleElementsVisibility({
				elements: [{ trackId, elementId: f.source.id }],
			});
			expect(f.active().tracks.main.elements[0].hidden).toBe(true);
			const hiddenClip = await f.session.snapshot();
			const onHiddenClip = await insertGauge(f.editor, gaugeId, 11);
			expect(onHiddenClip.gauge.sourceElementId).toBeUndefined();
			expect(onHiddenClip.gauge.mediaId).toBeUndefined();
			await f.editor.command.undo();
			expect((await f.session.snapshot()).scenes).toEqual(hiddenClip.scenes);
			await f.editor.command.undo();
			expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
		} finally {
			await f.dispose();
		}
	});

	test(`real Rust WASM ${gaugeId} selects the latest visible covering video across tracks`, async () => {
		const earlier = videoElement({
			id: "earlier-video",
			mediaId: "earlier-media",
			startTime: ticks(5),
			duration: ticks(100),
		});
		const later = videoElement({
			id: "later-video",
			mediaId: "later-media",
			startTime: ticks(20),
			duration: ticks(100),
		});
		const hidden = videoElement({
			id: "hidden-video",
			mediaId: "hidden-media",
			startTime: ticks(21),
			duration: ticks(100),
			hidden: true,
		});
		const overlay = [
			videoTrack({ elements: [earlier] }),
			videoTrack({ elements: [later, hidden] }),
		];
		const f = await openFixture(overlay);
		try {
			const before = await f.session.snapshot();
			for (const [time, source] of [
				[11, f.source],
				[21, later],
			] as const) {
				const { gauge } = await insertGauge(f.editor, gaugeId, time);
				expect(gauge.sourceElementId).toBe(source.id);
				expect(gauge.mediaId).toBe(source.mediaId);
				expect(f.active().tracks.main.elements).toEqual([f.source]);
				expect(
					f.active().tracks.overlay.filter((track) => track.type === "video"),
				).toEqual(overlay);
				await f.editor.command.undo();
				expect((await f.session.snapshot()).scenes).toEqual(before.scenes);
			}
		} finally {
			await f.dispose();
		}
	});
}
