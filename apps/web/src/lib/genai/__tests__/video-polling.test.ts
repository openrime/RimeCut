import { describe, expect, it, mock } from "bun:test";
import { pollVideoTask } from "../video/polling";
import type { VideoProviderAdapter } from "../video/types";

const credentials = { apiKey: "key", baseUrl: "url", model: "model" };

describe("pollVideoTask", () => {
	it("polls until a terminal snapshot", async () => {
		const statuses = ["queued", "running", "succeeded"] as const;
		let index = 0;
		const adapter = {
			pollingDelaysMs: [0],
			create: mock(),
			cancel: mock(),
			get: mock(async () => ({
				taskId: "task-1",
				status: statuses[index++] ?? "succeeded",
			})),
		} satisfies VideoProviderAdapter;
		const snapshots: string[] = [];

		await expect(
			pollVideoTask({
				adapter,
				credentials,
				taskId: "task-1",
				signal: new AbortController().signal,
				onProgress: (snapshot) => snapshots.push(snapshot.status),
			}),
		).resolves.toMatchObject({ status: "succeeded" });
		expect(snapshots).toEqual(["queued", "running", "succeeded"]);
	});

	it("rejects when aborted during a polling delay", async () => {
		const controller = new AbortController();
		const adapter = {
			pollingDelaysMs: [60_000],
			create: mock(),
			cancel: mock(),
			get: mock(async () => ({ taskId: "task-1", status: "running" as const })),
		} satisfies VideoProviderAdapter;
		const pending = pollVideoTask({
			adapter,
			credentials,
			taskId: "task-1",
			signal: controller.signal,
		});
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	});
});
