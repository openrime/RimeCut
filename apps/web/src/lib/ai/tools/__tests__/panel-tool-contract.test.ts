import { afterEach, expect, test } from "bun:test";
import { resolveMediaAsset } from "../media/resolve-media";
import { validateParameterValues } from "../parameter-values";
import { getElementParams } from "@/lib/params/registry";
import {
	startHostTask,
	getHostTask,
	cancelHostTask,
} from "@/lib/ai/host-tasks";
import { textElement, videoElement } from "@/test-utils/factories";

const activeTasks: string[] = [];
afterEach(() => {
	for (const id of activeTasks.splice(0)) {
		try {
			cancelHostTask(id, "p");
		} catch {}
	}
});

test("media discovery accepts unique full or prefix IDs and rejects ambiguity", () => {
	const assets = [
		{ id: "abc123456789", name: "Camera A" },
		{ id: "abc1234fffff", name: "Camera B" },
	];
	expect(resolveMediaAsset(assets as never, "abc123456789")?.name).toBe(
		"Camera A",
	);
	expect(resolveMediaAsset(assets as never, "Camera")).toBeNull();
	expect(resolveMediaAsset(assets as never, "abc1234")).toBeNull();
});

test("static text params are validated by the shared registry and volume stays in dB", () => {
	const element = textElement({ id: "title" });
	const params = getElementParams({ element });
	expect(
		validateParameterValues(params, { content: "Updated", fontSize: 42 }),
	).toMatchObject({ content: "Updated", fontSize: 42 });
	expect(() => validateParameterValues(params, { unknown: true })).toThrow();
	const videoParams = getElementParams({
		element: videoElement({ id: "clip" }),
	});
	expect(validateParameterValues(videoParams, { volume: -12 })).toEqual({
		volume: -12,
	});
	expect(() =>
		validateParameterValues(videoParams, { volume: 1.2 }),
	).not.toThrow();
});

test("host tasks remain project-scoped and cancellation is observable", async () => {
	let release: (() => void) | undefined;
	const task = startHostTask(
		{ projectId: "p", sceneId: "s", kind: "probe" },
		async (signal) => {
			await new Promise<void>((resolve) => {
				release = resolve;
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
			return { ok: true };
		},
	);
	activeTasks.push(task.id);
	expect(getHostTask(task.id, "p").status).toBe("running");
	expect(() => getHostTask(task.id, "other")).toThrow();
	await new Promise((resolve) => setTimeout(resolve, 0));
	const cancelled = cancelHostTask(task.id, "p");
	expect(["cancelling", "running", "cancelled"]).toContain(cancelled.status);
	release?.();
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(getHostTask(task.id, "p").status).toBe("cancelled");
});
