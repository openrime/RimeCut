import { join } from "node:path";
import type { EditorCore } from "../../../apps/web/src/core";
import type { SceneTracks } from "../../../apps/web/src/lib/timeline";
import {
	importMedia,
	openNewProject,
	waitForMediaItem,
} from "../helpers/editor";
import { WINDOWS_FIXTURE } from "../helpers/windows-history";
import {
	expectSettledWorkerEdit,
	observeWorkerEdits,
	readWorkerEdits,
} from "../helpers/worker-observer";

type EditorWindow = Window & { __rimecutEditor?: EditorCore };
type State = { revision: number; tracks: SceneTracks };
async function state(): Promise<State> {
	const result = await browser.executeAsync<State | { failure: string }, []>(
		(done) => {
			void (async () => {
				const editor = (window as EditorWindow).__rimecutEditor;
				if (!editor) throw new Error("production editor unavailable");
				const scene = editor.scenes.getActiveScene();
				const session = editor.getHeadlessSession();
				if (!session) throw new Error("production Session unavailable");
				const snapshot = await session.snapshot();
				const payload = snapshot.scenes.find(
					(entry) => entry.sceneId === scene.id,
				)?.payload;
				const stored =
					payload && typeof payload === "object" && "scenePayload" in payload
						? payload.scenePayload
						: payload;
				if (!stored || typeof stored !== "object" || !("tracks" in stored))
					throw new Error("canonical scene unavailable");
				if (JSON.stringify(stored.tracks) !== JSON.stringify(scene.tracks))
					throw new Error("UI and Session diverged");
				done({ revision: snapshot.revision.counter, tracks: scene.tracks });
			})().catch((error) => done({ failure: String(error) }));
		},
	);
	if ("failure" in result) throw new Error(result.failure);
	return result;
}

describe("Native canonical resize", () => {
	it("previews an actual edge drag locally and settles one Rust resize with exact history and durable reopen", async function () {
		this.timeout(300_000);
		await openNewProject();
		await $('[data-testid="media-import-input"]').waitForExist({
			timeout: 30_000,
		});
		await importMedia(WINDOWS_FIXTURE, true);
		await waitForMediaItem(30000);
		await $('[data-testid="add-to-timeline"]').click();
		const clip = await $('[data-testid="timeline-element"]');
		await clip.waitForExist({ timeout: 30000 });
		await clip.click();
		const handle = await $('button[aria-label="Right resize handle"]');
		await handle.waitForExist({ timeout: 30000 });
		await observeWorkerEdits();
		const before = await state();
		const start = (await readWorkerEdits()).length;
		const origin = await browser.execute(() => {
			const handle = document.querySelector(
				'button[aria-label="Right resize handle"]',
			);
			if (!handle) throw new Error("actual resize handle unavailable");
			const rect = handle.getBoundingClientRect();
			const point = {
				x: rect.left + rect.width / 2,
				y: rect.top + rect.height / 2,
			};
			handle.dispatchEvent(
				new MouseEvent("mousedown", {
					bubbles: true,
					button: 0,
					clientX: point.x,
					clientY: point.y,
				}),
			);
			document.dispatchEvent(
				new MouseEvent("mousemove", {
					bubbles: true,
					buttons: 1,
					clientX: point.x - 35,
					clientY: point.y,
				}),
			);
			return point;
		});
		expect(await state()).toEqual(before);
		await browser.execute((origin) => {
			document.dispatchEvent(
				new MouseEvent("mouseup", {
					bubbles: true,
					button: 0,
					clientX: origin.x - 35,
					clientY: origin.y,
				}),
			);
		}, origin);
		await expectSettledWorkerEdit(start, "timeline.resize");
		const after = await state();
		expect(after.revision).toBe(before.revision + 1);
		const original = before.tracks.main.elements[0];
		const resized = after.tracks.main.elements[0];
		if (!original || !resized) throw new Error("imported clip unavailable");
		expect(resized.duration).toBeLessThan(original.duration);
		expect(resized.duration).toBeGreaterThan(0);
		expect(resized.trimEnd - original.trimEnd).toBe(
			original.duration - resized.duration,
		);
		const expected = structuredClone(before.tracks);
		expected.main.elements[0] = {
			...original,
			duration: resized.duration,
			trimEnd: resized.trimEnd,
		};
		expect(after.tracks).toEqual(expected);
		await browser.keys(["Control", "z"]);
		await browser.waitUntil(
			async () => (await state()).revision > after.revision,
			{ timeout: 30000 },
		);
		const undone = await state();
		expect(undone.tracks).toEqual(before.tracks);
		await browser.keys(["Control", "Shift", "z"]);
		await browser.waitUntil(
			async () => (await state()).revision > undone.revision,
			{ timeout: 30000 },
		);
		expect((await state()).tracks).toEqual(after.tracks);
		const saved = await browser.executeAsync<string | null, []>((done) => {
			const editor = (window as EditorWindow).__rimecutEditor;
			if (!editor) {
				done("editor unavailable");
				return;
			}
			void editor.save.flush().then(
				() => done(null),
				(error) => done(String(error)),
			);
		});
		expect(saved).toBeNull();
		await browser.refresh();
		await $('[data-testid="timeline-element"]').waitForExist({
			timeout: 30000,
		});
		expect((await state()).tracks).toEqual(after.tracks);
		if (process.env.RIMECUT_E2E_RESULTS)
			await browser.saveScreenshot(
				join(process.env.RIMECUT_E2E_RESULTS, "native-resize-reopened.png"),
			);
	});
});
