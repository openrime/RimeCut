import type {
	ClipboardHandler,
	ElementClipboardItem,
	ElementsPasteAction,
} from "../types";
import type { TimelineElement } from "@/lib/timeline";

function portableClone<T>(value: T): T {
	return clonePortable(value, "") as T;
}

function clonePortable(
	value: unknown,
	path: string,
	isTemplateMeta = false,
): unknown {
	if (value === null || typeof value === "string" || typeof value === "boolean")
		return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value))
			throw new Error(`Clipboard value is not portable: ${path || "value"}`);
		return value;
	}
	if (value instanceof Date) return value.toISOString();
	if (typeof value !== "object")
		throw new Error(`Clipboard value is not portable: ${path || "value"}`);
	if (typeof AudioBuffer !== "undefined" && value instanceof AudioBuffer)
		throw new Error(`Clipboard AudioBuffer outside audio.buffer: ${path}`);
	if (Array.isArray(value))
		return value.map((child, index) => {
			if (child === undefined)
				throw new Error(`Clipboard value is not portable: ${path}[${index}]`);
			return clonePortable(child, `${path}[${index}]`);
		});
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null)
		throw new Error(`Clipboard value is not portable: ${path || "value"}`);
	const object = value as Record<string, unknown>;
	const result: Record<string, unknown> = Object.create(null);
	for (const [key, child] of Object.entries(object)) {
		if (child === undefined) continue;
		if (
			key === "buffer" &&
			object.type === "audio" &&
			typeof AudioBuffer !== "undefined" &&
			child instanceof AudioBuffer
		)
			continue;
		if (
			key === "thumbnail" &&
			isTemplateMeta &&
			typeof child === "string" &&
			/^data:image\//i.test(child)
		) {
			result[key] = "";
			continue;
		}
		result[key] = clonePortable(
			child,
			path ? `${path}.${key}` : key,
			object.type === "template-clip" && key === "templateMeta",
		);
	}
	return result;
}

export const ElementsClipboardHandler = {
	type: "elements",

	canCopy({ selectedElements }) {
		return selectedElements.length > 0;
	},

	copy({ editor, selectedElements }) {
		if (selectedElements.length === 0) return null;
		const results = editor.timeline.getElementsWithTracks({
			elements: selectedElements,
		});
		const items: ElementClipboardItem[] = results.map(({ track, element }) => {
			const { id: _elementId, ...elementWithoutId } = portableClone(
				element,
			) as TimelineElement;
			return {
				trackId: track.id,
				trackType: track.type,
				element: elementWithoutId,
			};
		});
		if (items.length === 0) return null;
		return { type: "elements", items };
	},

	paste(entry, context): ElementsPasteAction | null {
		if (entry.items.length === 0) return null;
		return {
			kind: "elements-paste",
			time: context.time,
			items: portableClone(entry.items),
		};
	},
} satisfies ClipboardHandler<"elements">;
