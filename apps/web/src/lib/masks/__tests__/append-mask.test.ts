import { describe, expect, it } from "bun:test";
import type { Mask } from "../types";
import { appendMask } from "../append-mask";
import {
	resolveActiveMaskId,
	useActiveMaskStore,
} from "@/stores/active-mask-store";

const mask = (id: string): Mask => ({
	id,
	type: "rectangle",
	params: {
		centerX: 0,
		centerY: 0,
		width: 0.5,
		height: 0.5,
		rotation: 0,
		scale: 1,
		feather: 0,
		inverted: false,
		strokeColor: "#ffffff",
		strokeWidth: 0,
		strokeAlign: "center",
	},
});

describe("active mask selection", () => {
	it("tracks the active mask per element without sharing tab state", () => {
		useActiveMaskStore.setState({ activeMaskByElement: {} });
		const setActiveMask = useActiveMaskStore.getState().setActiveMask;
		setActiveMask({
			projectId: "project-a",
			trackId: "track-a",
			elementId: "clip",
			maskId: "ellipse",
		});
		setActiveMask({
			projectId: "project-a",
			trackId: "track-b",
			elementId: "clip",
			maskId: "rectangle",
		});
		setActiveMask({
			projectId: "project-b",
			trackId: "track-a",
			elementId: "clip",
			maskId: "star",
		});

		const active = useActiveMaskStore.getState().activeMaskByElement;
		expect(active['["project-a","track-a","clip"]']).toBe("ellipse");
		expect(active['["project-a","track-b","clip"]']).toBe("rectangle");
		expect(active['["project-b","track-a","clip"]']).toBe("star");
		useActiveMaskStore.setState({ activeMaskByElement: {} });
	});

	it("uses the tab mask unless a point selection targets another mask", () => {
		expect(
			resolveActiveMaskId({
				maskIds: ["first", "second"],
				storedMaskId: "second",
			}),
		).toBe("second");
		expect(
			resolveActiveMaskId({
				maskIds: ["first", "second"],
				storedMaskId: "second",
				selectedPointMaskId: "first",
			}),
		).toBe("first");
		expect(
			resolveActiveMaskId({
				maskIds: ["first", "second"],
				storedMaskId: "removed",
			}),
		).toBe("first");
	});
});

describe("appendMask", () => {
	it("keeps existing mask identities and appends the new mask", () => {
		const first = mask("first");
		const second = mask("second");
		const result = appendMask([first], second);

		expect(result).toEqual([first, second]);
		expect(result[0]).toBe(first);
		expect(result).not.toBe([first]);
	});

	it("starts a new group when the element has no masks", () => {
		const next = mask("first");
		expect(appendMask(undefined, next)).toEqual([next]);
	});
});
