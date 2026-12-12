import { describe, expect, test } from "bun:test";
import { ClipboardManager } from "@/core/managers/clipboard-manager";
import { ElementsClipboardHandler } from "../handlers/elements";
import type { CopyContext } from "../types";
import { ZERO_MEDIA_TIME } from "@/lib/wasm";

const element = (extra: Record<string, unknown> = {}) =>
	({
		id: "source-id",
		type: "video",
		name: "clip",
		mediaId: "media-1",
		startTime: 10,
		duration: 20,
		trimStart: 0,
		trimEnd: 0,
		params: { nested: { value: 1 } },
		...extra,
	}) as never;

function objectValue(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object") throw new Error("object expected");
	return value as Record<string, unknown>;
}

function copyContext(source: unknown): CopyContext {
	return {
		editor: {
			timeline: {
				getElementsWithTracks: () => [
					{
						track: { id: "source-track", type: "video" },
						element: source,
					},
				],
			},
		},
		selectedElements: [{ trackId: "source-track", elementId: "source-id" }],
		selectedKeyframes: [],
	} as unknown as CopyContext;
}

describe("ordinary element clipboard ownership", () => {
	test("copies an immutable portable snapshot and preserves unknown fields", () => {
		const source = objectValue(element({ extra: { nested: true } }));
		const entry = ElementsClipboardHandler.copy(copyContext(source));
		expect(entry).not.toBeNull();
		if (!entry) return;
		expect(entry.items[0]?.element).not.toHaveProperty("id");
		const sourceExtra = objectValue(source.extra);
		sourceExtra.nested = false;
		const copiedExtra = objectValue(objectValue(entry.items[0]?.element).extra);
		copiedExtra.nested = false;
		expect(sourceExtra).toEqual({ nested: false });
		const action = ElementsClipboardHandler.paste(entry, {
			...copyContext(source),
			time: ZERO_MEDIA_TIME,
		});
		expect(action?.kind).toBe("elements-paste");
		if (!action || action.kind !== "elements-paste") return;
		const actionParams = objectValue(action.items[0]!.element.params);
		const actionNested = objectValue(actionParams.nested);
		actionNested.value = 9;
		const entryParams = objectValue(entry.items[0]!.element.params);
		expect(entryParams).toEqual({ nested: { value: 1 } });
	});

	test("strips only known template posters and rejects nonportable values", () => {
		const template = element({
			type: "template-clip",
			templateMeta: { thumbnail: "data:image/png;base64,poster", note: "keep" },
			templateScene: { tracks: { main: { elements: [] }, overlay: [] } },
		});
		const copied = ElementsClipboardHandler.copy(copyContext(template));
		expect(copied?.items[0]?.element).toMatchObject({
			templateMeta: { thumbnail: "", note: "keep" },
		});
		const ordinary = element({ thumbnail: "data:image/png;base64,keep" });
		expect(ElementsClipboardHandler.copy(copyContext(ordinary))).toBeTruthy();
		expect(() =>
			ElementsClipboardHandler.copy(
				copyContext(element({ params: { bad: NaN } })),
			),
		).toThrow("not portable");
		expect(() =>
			ElementsClipboardHandler.copy(
				copyContext(element({ params: { bad: new Map() } })),
			),
		).toThrow("not portable");
	});

	test("ClipboardManager protects its stored entry from callers", () => {
		const source = element({ extra: { value: 1 } });
		const editor = {
			timeline: {
				getElementsWithTracks: () => [
					{ track: { id: "source-track", type: "video" }, element: source },
				],
			},
			selection: {
				getSelectedElements: () => [
					{ trackId: "source-track", elementId: "source-id" },
				],
				getSelectedKeyframes: () => [],
			},
		} as never;
		const manager = new ClipboardManager(editor);
		expect(manager.copy()).toBe(true);
		const exposed = manager.getEntry();
		if (!exposed || exposed.type !== "elements") return;
		const exposedExtra = objectValue(
			objectValue(exposed.items[0]?.element).extra,
		);
		exposedExtra.value = 99;
		const retained = manager.getEntry();
		if (!retained || retained.type !== "elements") return;
		expect(objectValue(objectValue(retained.items[0]?.element).extra)).toEqual({
			value: 1,
		});
	});
});
