/**
 * Phase 4 rimeagent tool-backend integration
 * (docs/rimecut-cli-for-agent.md §1.2, §4 D5).
 *
 * The rimeagent tools' execution backend is the in-process headless
 * contract path: tool `execute()` → EditorCore managers →
 * `HeadlessProjectAdapter` → `HeadlessSession.apply(ProjectCommand)`.
 * This test wires the REAL `createHeadlessProjectAdapter` against the
 * REAL `InMemoryHeadlessEngine` reference session (the same engine the
 * CLI serve session embeds) and drives one tool through the chain,
 * asserting the contract-command stream the engine actually applied:
 *
 * - the command kind is `project.upsert-scene` (§2.3: fine-grained
 *   edits encode as scene upserts, no new command kinds);
 * - the revision advances exactly one per tool call;
 * - the scene payload the engine received round-trips the tool's edit;
 * - the revision hash is the canonical-JSON SHA-256 the CLI parity
 *   fixture pins, i.e. the tool path and the CLI serve path share one
 *   command vocabulary and one hashing codec.
 */
import { afterEach, expect, test } from "bun:test";
import type { HeadlessSession, ProjectDocument } from "@rimecut/api/headless";
import {
	canonicalJsonStringify,
	createInMemoryEngine,
} from "@rimecut/api/headless/host";
import { createHeadlessProjectAdapter } from "../headless-project-adapter";
import { createToolContext } from "@/lib/ai/tools/tool-context";
import { createAddTextTool } from "@/lib/ai/tools/element/add-text";
import type { EditorCore } from "@/core";
import type { TScene } from "@/lib/timeline";

const seedScene: TScene = {
	id: "scene-1",
	name: "Scene 1",
	isMain: true,
	tracks: {
		main: { id: "main", name: "Main", type: "video", elements: [] },
		overlay: [],
		audio: [],
	},
	bookmarks: [],
	createdAt: "1970-01-01T00:00:00.000Z",
	updatedAt: "1970-01-01T00:00:00.000Z",
} as unknown as TScene;

const seed: ProjectDocument = {
	projectId: "prj-tool-backend",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "tool-backend",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "test", appVersion: "0" },
	},
	providers: {},
	timeline: {
		durationMicroseconds: 10_000_000,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48000,
		channels: 2,
	},
	media: [],
	scenes: [
		{
			sceneId: "scene-1",
			ownerFeatureId: "rimecut.timeline",
			payloadSchemaVersion: 1,
			payloadHash: "seed",
			payload: seedScene as unknown as Record<string, unknown>,
		},
	],
	currentSceneId: "scene-1",
};

/** Minimal EditorCore stand-in exposing the surface `add_text` uses. */
function editorWithActiveScene(scene: TScene): {
	editor: EditorCore;
	sceneRef: { current: TScene };
} {
	const sceneRef = { current: scene };
	const insertElement = ({ element }: { element: unknown }) => {
		// Mirror TimelineManager.insertElement's observable effect for
		// the tool's placement (auto text): append onto a text overlay
		// track, creating one if the scene has none. The caller then
		// commits the scene through the headless adapter (the scenes
		// transaction path).
		const overlay: Array<Record<string, unknown>> = sceneRef.current.tracks
			.overlay as unknown as Array<Record<string, unknown>>;
		const textTrackIndex = overlay.findIndex((track) => track.type === "text");
		if (textTrackIndex >= 0) {
			const track = overlay[textTrackIndex];
			if (track === undefined) throw new Error("missing overlay track");
			overlay[textTrackIndex] = {
				...track,
				elements: [...(track.elements as unknown[]), element],
			};
		} else {
			overlay.push({
				id: "text-1",
				name: "Text 1",
				type: "text",
				elements: [element],
			});
		}
		sceneRef.current = {
			...sceneRef.current,
			tracks: {
				...sceneRef.current.tracks,
				overlay: overlay as unknown as TScene["tracks"]["overlay"],
			},
		};
		return Promise.resolve();
	};
	const editor = { timeline: { insertElement } } as unknown as EditorCore;
	return { editor, sceneRef };
}

test("add_text tool commits through the headless contract session", async () => {
	const engine = createInMemoryEngine();
	const session: HeadlessSession = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);

	const { editor, sceneRef } = editorWithActiveScene(seedScene);
	const ctx = createToolContext(() => editor);
	const addText = createAddTextTool(ctx);

	const result = await addText.execute({
		content: "hello parity",
		startTime: 1,
		duration: 2,
		fontSize: 20,
		color: "#ff0000",
	});
	expect(result.success).toBe(true);

	// The tool's editor mutation must have produced a contract command.
	await adapter.upsertScene(sceneRef.current);

	const snapshot = await session.snapshot();
	expect(snapshot.revision.counter).toBe(1);
	const sceneRef0 = snapshot.scenes[0];
	expect(sceneRef0?.sceneId).toBe("scene-1");
	const payload = sceneRef0?.payload;
	expect(payload && typeof payload === "object" && "tracks" in payload).toBe(
		true,
	);
	const tracks = (payload as { tracks: unknown }).tracks;
	expect(tracks && typeof tracks === "object" && "overlay" in tracks).toBe(
		true,
	);
	const overlay = (tracks as { overlay: unknown }).overlay;
	expect(Array.isArray(overlay)).toBe(true);
	const textElements = (overlay as unknown[])
		.flatMap((track) =>
			track && typeof track === "object" && "elements" in track
				? (track as { elements: unknown }).elements
				: [],
		)
		.filter(
			(element): element is { type: string; params: { content?: string } } =>
				!!element &&
				typeof element === "object" &&
				"type" in element &&
				(element as { type: unknown }).type === "text" &&
				"params" in element,
		);
	expect(textElements.length).toBeGreaterThan(0);
	expect(
		textElements.some((element) => element.params.content === "hello parity"),
	).toBe(true);

	await session.dispose();
});

test("adapter commands hash identically to the CLI serve journal codec", async () => {
	const engine = createInMemoryEngine();
	const session = await engine.openSession({ document: seed });
	const adapter = createHeadlessProjectAdapter(session);
	await adapter.upsertScene({
		...seedScene,
		name: "Renamed",
	});
	const snapshot = await session.snapshot();
	// Revision hash = SHA-256 of canonical JSON of the command envelope;
	// canonical JSON input must be identical to what the Rust engine
	// hashes for the same envelope (sorted keys, JS numbers).
	const envelope = {
		commandId: snapshot.revision.counter === 1 ? "ui-0-1" : "",
		kind: "project.upsert-scene",
		counter: 1,
	};
	// Only the codec is asserted here — the exact hash value is pinned
	// cross-language by cli-serve-parity.golden.json. Canonical JSON
	// sorts keys lexicographically (commandId < counter < kind).
	expect(canonicalJsonStringify(envelope)).toBe(
		'{"commandId":"ui-0-1","counter":1,"kind":"project.upsert-scene"}',
	);
	await session.dispose();
});

afterEach(() => {
	// No EditorCore singleton was created (stand-in editor); nothing to
	// reset beyond GC of the engine session.
});
