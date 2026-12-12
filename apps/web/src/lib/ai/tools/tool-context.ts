import type { MediaTime } from "@/lib/wasm";
import type { EditorCore } from "@/core";
import type { HeadlessCommandOrigin } from "@/core/managers/headless-project-adapter";
import type { HeadlessSession } from "@rimecut/api/headless";
import type { TimelineElement, TimelineTrack } from "@/lib/timeline/types";
import type { OverlapInfo } from "../context/overlap-detector";
import {
	resolveElement,
	resolveTrack,
	findTrackForElement,
} from "../context/id-resolver";
import { secondsToTicks, ticksToSeconds } from "../context/unit-convert";
import { detectOverlap } from "../context/overlap-detector";
import { buildTimelineContext } from "../context/timeline-context";

export interface ToolContext {
	editor: () => EditorCore;
	resolve: {
		element: (
			query: string,
		) => { element: TimelineElement; track: TimelineTrack } | null;
		track: (query: string) => TimelineTrack | null;
		findTrackForElement: (elementId: string) => TimelineTrack | null;
	};
	convert: {
		toInternalUnit: (externalValue: number) => number;
		toExternalUnit: (internalValue: number) => number;
		toTicks: (seconds: number) => MediaTime;
		toSeconds: (ticks: number) => number;
	};
	detect: {
		overlap: (
			track: TimelineTrack,
			excludeId: string,
			start: number,
			dur: number,
		) => OverlapInfo | null;
	};
	buildTimelineContext: () => string | null;
}

// Only tool facades consult this scope. Raw EditorCore/UI manager calls never do.
let executionScope:
	| {
			origin: HeadlessCommandOrigin;
			session: HeadlessSession;
	  }
	| undefined;

export async function withToolCommandOrigin<T>(
	origin: HeadlessCommandOrigin,
	session: HeadlessSession,
	operation: () => Promise<T>,
): Promise<T> {
	const previous = executionScope;
	executionScope = { origin, session };
	try {
		return await operation();
	} finally {
		executionScope = previous;
	}
}

const managerKeys: Record<string, true> = {
	timeline: true,
	command: true,
	playback: true,
	scenes: true,
	project: true,
	media: true,
	renderer: true,
	save: true,
	audio: true,
	selection: true,
	clipboard: true,
	diagnostics: true,
	ai: true,
	templates: true,
	editor: true,
	headlessAdapter: true,
};

function toolEditorFacade(
	editor: EditorCore,
	origin: HeadlessCommandOrigin,
	expectedSession: HeadlessSession,
): EditorCore {
	const proxies = new WeakMap<object, object>();
	function facade<T extends object>(target: T): T {
		const cached = proxies.get(target);
		if (cached) return cached as T;
		const proxy = new Proxy(target, {
			get(raw, key, receiver) {
				const value = Reflect.get(raw, key, receiver);
				if (typeof value === "function")
					return (...args: unknown[]) =>
						origin(() => {
							if (editor.getHeadlessSession() !== expectedSession)
								throw new Error(
									"Agent command session changed; stale project binding",
								);
							const result = Reflect.apply(value, receiver, args);
							return key === "getHeadlessAdapter" && result
								? facade(result)
								: result;
						});
				if (
					typeof key === "string" &&
					managerKeys[key] &&
					value &&
					typeof value === "object"
				)
					return facade(value);
				return value;
			},
		});
		proxies.set(target, proxy);
		proxies.set(proxy, proxy);
		return proxy;
	}
	return facade(editor);
}

export function createToolContext(getEditor: () => EditorCore): ToolContext {
	return {
		editor: () => {
			const editor = getEditor();
			return executionScope
				? toolEditorFacade(
						editor,
						executionScope.origin,
						executionScope.session,
					)
				: editor;
		},
		resolve: {
			element: resolveElement,
			track: resolveTrack,
			findTrackForElement,
		},
		convert: {
			toInternalUnit: secondsToTicks,
			toExternalUnit: ticksToSeconds,
			toTicks: secondsToTicks,
			toSeconds: ticksToSeconds,
		},
		detect: {
			overlap: detectOverlap,
		},
		buildTimelineContext,
	};
}
