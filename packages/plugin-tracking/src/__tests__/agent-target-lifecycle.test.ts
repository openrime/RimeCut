import { expect, test } from "bun:test";
import type { PluginToolHost } from "@rimecut/api";
import { trackingSkill } from "../skill";

function createTestHost(options: {
	getParams: () => Record<string, unknown>;
	onUpdateElements: (updates: {
		updates: Array<{
			trackId: string;
			elementId: string;
			patch: Record<string, unknown>;
		}>;
	}) => Promise<void>;
}): PluginToolHost {
	return {
		getOutputAspect: () => 16 / 9,
		resolveElement: () => ({
			element: { id: "clip", params: options.getParams() },
			track: { id: "video" },
		}),
		updateElements: options.onUpdateElements,
		applyMovementPreset: async () => {
			throw new Error("applyMovementPreset is not expected in target tests");
		},
		getMediaAsset: () => null,
		getIsPlaying: () => false,
		pausePlayback: () => false,
	};
}

test("Agent can create, move, lock and remove a tracking marker through one host commit each", async () => {
	const tool = trackingSkill.toolFactories?.find(
		(entry) => entry.name === "manage_tracking_target",
	);
	expect(tool?.hostUndoable).toBe(true);
	if (!tool) throw new Error("tracking target tool is missing");
	let params: Record<string, unknown> = {};
	let commits = 0;
	const host = createTestHost({
		getParams: () => params,
		onUpdateElements: async ({ updates }) => {
			commits += 1;
			params = updates[0]?.patch.params as Record<string, unknown>;
		},
	});
	const added = await tool.execute(
		{
			elementId: "clip",
			action: "add",
			kind: "marker",
			position: { x: 0.4, y: 0.6 },
			referenceFrame: 12,
		},
		host,
	);
	expect(added.success).toBe(true);
	const marker = JSON.parse(params["tracking.markersList"] as string)[0] as {
		id: string;
		position: { x: number; y: number };
		locked: boolean;
	};
	expect(marker.position).toEqual({ x: 0.4, y: 0.6 });
	await tool.execute(
		{
			elementId: "clip",
			action: "update",
			kind: "marker",
			id: marker.id,
			position: { x: 0.7, y: 0.2 },
		},
		host,
	);
	await tool.execute(
		{
			elementId: "clip",
			action: "lock",
			kind: "marker",
			id: marker.id,
			locked: true,
		},
		host,
	);
	expect(JSON.parse(params["tracking.markersList"] as string)[0]).toMatchObject(
		{ position: { x: 0.7, y: 0.2 }, locked: true },
	);
	await tool.execute(
		{ elementId: "clip", action: "remove", kind: "marker", id: marker.id },
		host,
	);
	expect(params["tracking.markersList"]).toBe("[]");
	expect(params["tracking.markers"]).toBe(0);
	expect(commits).toBe(4);
});

test("invalid target geometry and malformed serialized state never commit", async () => {
	const tool = trackingSkill.toolFactories?.find(
		(entry) => entry.name === "manage_tracking_target",
	);
	if (!tool) throw new Error("tracking target tool is missing");
	let commits = 0;
	let params: Record<string, unknown> = {};
	const host = createTestHost({
		getParams: () => params,
		onUpdateElements: async () => {
			commits += 1;
		},
	});
	const invalid = await tool.execute(
		{
			elementId: "clip",
			action: "add",
			kind: "region",
			bbox: { x: 0, y: 0, width: 0, height: 1 },
			referenceFrame: 0,
		},
		host,
	);
	expect(invalid.success).toBe(false);
	expect(commits).toBe(0);
	params = { "tracking.markersList": "not-json" };
	const malformed = await tool.execute(
		{
			elementId: "clip",
			action: "add",
			kind: "marker",
			position: { x: 0, y: 0 },
			referenceFrame: 0,
		},
		host,
	);
	expect(malformed.success).toBe(false);
	expect(commits).toBe(0);
});
