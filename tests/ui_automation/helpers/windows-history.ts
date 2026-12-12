import {
	addClipToTimeline,
	getTestPlatform,
	importMedia,
	openNewProject,
	waitForMediaItem,
} from "./editor";

export const WINDOWS_FIXTURE = "test-video.mp4";
export const TICKS_PER_SECOND = 120_000;
export const FRAME_15 = 60_000;

export interface SavedElement {
	id: string;
	type?: string;
	mediaId?: string;
	name?: string;
	startTime: number;
	duration: number;
	trimStart: number;
	trimEnd: number;
	sourceDuration?: number;
}

export interface SavedProject {
	metadata: { id: string; duration: number };
	scenes: Array<{
		id: string;
		tracks: { main: { id: string; elements: SavedElement[] } };
	}>;
	currentSceneId: string;
	settings: object;
}

const isFiniteNumber = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value);

function parseElement(value: unknown): SavedElement | null {
	if (
		typeof value !== "object" ||
		value === null ||
		!("id" in value) ||
		!("startTime" in value) ||
		!("duration" in value) ||
		!("trimStart" in value) ||
		!("trimEnd" in value)
	)
		return null;
	const { id, startTime, duration, trimStart, trimEnd } = value;
	const type = "type" in value ? value.type : undefined;
	const mediaId = "mediaId" in value ? value.mediaId : undefined;
	const name = "name" in value ? value.name : undefined;
	const sourceDuration =
		"sourceDuration" in value ? value.sourceDuration : undefined;
	if (
		typeof id !== "string" ||
		!isFiniteNumber(startTime) ||
		!isFiniteNumber(duration) ||
		!isFiniteNumber(trimStart) ||
		!isFiniteNumber(trimEnd) ||
		(type !== undefined && typeof type !== "string") ||
		(mediaId !== undefined && typeof mediaId !== "string") ||
		(name !== undefined && typeof name !== "string") ||
		(sourceDuration !== undefined && !isFiniteNumber(sourceDuration))
	)
		return null;
	return {
		id,
		type,
		mediaId,
		name,
		startTime,
		duration,
		trimStart,
		trimEnd,
		sourceDuration,
	};
}

function parseProject(value: unknown): SavedProject | null {
	if (
		typeof value !== "object" ||
		value === null ||
		!("metadata" in value) ||
		!("scenes" in value) ||
		!("currentSceneId" in value) ||
		!("settings" in value)
	)
		return null;
	const { metadata, scenes: rawScenes, currentSceneId, settings } = value;
	if (
		typeof metadata !== "object" ||
		metadata === null ||
		!("id" in metadata) ||
		!("duration" in metadata) ||
		typeof metadata.id !== "string" ||
		!isFiniteNumber(metadata.duration) ||
		!Array.isArray(rawScenes) ||
		typeof currentSceneId !== "string" ||
		typeof settings !== "object" ||
		settings === null
	)
		return null;
	const scenes: SavedProject["scenes"] = [];
	for (const scene of rawScenes) {
		if (
			typeof scene !== "object" ||
			scene === null ||
			!("id" in scene) ||
			!("tracks" in scene) ||
			typeof scene.id !== "string" ||
			typeof scene.tracks !== "object" ||
			scene.tracks === null ||
			!("main" in scene.tracks)
		)
			return null;
		const main = scene.tracks.main;
		if (
			typeof main !== "object" ||
			main === null ||
			!("id" in main) ||
			!("elements" in main) ||
			typeof main.id !== "string" ||
			!Array.isArray(main.elements)
		)
			return null;
		const elements: SavedElement[] = [];
		for (const candidate of main.elements) {
			const element = parseElement(candidate);
			if (!element) return null;
			elements.push(element);
		}
		scenes.push({ id: scene.id, tracks: { main: { id: main.id, elements } } });
	}
	return {
		metadata: { id: metadata.id, duration: metadata.duration },
		scenes,
		currentSceneId,
		settings,
	};
}

export async function prepareWindowsProject(): Promise<void> {
	if (getTestPlatform() !== "windows")
		throw new Error(
			`Windows packaged E2E requires windows platform, got ${getTestPlatform()}`,
		);
	await browser.url("/projects");
	await browser.execute(() => {
		localStorage.clear();
		sessionStorage.clear();
		localStorage.setItem("rimecut-storage-persist-dismissed", "true");
		localStorage.setItem("rimecut-locale", "en");
		document.cookie =
			"rimecut-locale=en; path=/; max-age=31536000; SameSite=Lax";
		if (
			!(window as typeof window & { __TAURI_INTERNALS__?: unknown })
				.__TAURI_INTERNALS__
		)
			throw new Error(
				"Windows history E2E requires an installed Tauri runtime",
			);
	});
	await openNewProject();
	await importMedia(WINDOWS_FIXTURE, true);
	await waitForMediaItem(30000);
	await addClipToTimeline();
	await $(`[data-testid="timeline-element"]`).waitForExist({ timeout: 15000 });
}

export async function selectTimelineClip(index = 0): Promise<void> {
	const clips = await $$('[data-testid="timeline-element"]').getElements();
	const clip = clips[index];
	if (!clip) throw new Error(`timeline clip ${index} not found`);
	// The test-id root is a positioning wrapper; the nested clip body owns
	// onElementClick. Tauri's WebDriver invokes click() on the exact node.
	const body = await clip.$("div.size-full.flex-col");
	await body.waitForExist({ timeout: 15000 });
	await body.click();
	await $('[data-testid="properties-tab-media"]').waitForExist({
		timeout: 15000,
	});
}

export async function seekTimecode(timecode: string): Promise<void> {
	await $(`[title="Click to edit time"]`).click();
	const input = await $(`input[placeholder^="00:"]`);
	await input.waitForDisplayed({ timeout: 10000 });
	await input.clearValue();
	await input.setValue(timecode);
	if ((await input.getValue()) !== timecode)
		throw new Error(`timecode input did not accept ${timecode}`);
	await browser.keys("Enter");
	await browser.waitUntil(
		async () =>
			(await $(`[title="Click to edit time"]`).getText()) === timecode,
		{
			timeout: 15000,
			timeoutMsg: `visible playhead did not seek to ${timecode}`,
		},
	);
}

export async function readSavedProject(): Promise<SavedProject | null> {
	const projectId = decodeURIComponent(
		new URL(await browser.getUrl()).pathname.split("/").pop() ?? "",
	);
	const raw: unknown = await browser.executeAsync(
		(id: string, done: (value: unknown) => void) => {
			let db: IDBDatabase | undefined;
			const finish = (value: unknown) => {
				db?.close();
				db = undefined;
				done(value);
			};
			const request = indexedDB.open("video-editor-projects");
			request.onupgradeneeded = () => request.transaction?.abort();
			request.onerror = () => finish(null);
			request.onsuccess = () => {
				db = request.result;
				if (!db.objectStoreNames.contains("projects")) return finish(null);
				const get = db
					.transaction("projects", "readonly")
					.objectStore("projects")
					.get(id);
				get.onerror = () => finish(null);
				get.onsuccess = () => finish(get.result ?? null);
			};
		},
		projectId,
	);
	return parseProject(raw);
}

export async function waitForSavedProject(
	predicate: (project: SavedProject) => boolean,
	timeout = 30000,
): Promise<SavedProject> {
	let latest: SavedProject | null = null;
	await browser.waitUntil(
		async () => {
			latest = await readSavedProject();
			return latest !== null && predicate(latest);
		},
		{ timeout, timeoutMsg: "saved project did not reach expected state" },
	);
	if (!latest) throw new Error("saved project was unexpectedly empty");
	return latest;
}

export function mainElements(project: SavedProject): SavedElement[] {
	const scene =
		project.scenes.find((item) => item.id === project.currentSceneId) ??
		project.scenes[0];
	return scene?.tracks.main.elements ?? [];
}
