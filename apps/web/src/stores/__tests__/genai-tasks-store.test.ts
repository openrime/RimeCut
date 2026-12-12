import { beforeEach, describe, expect, it } from "bun:test";
import { useGenaiTasksStore } from "../genai-tasks-store";

describe("GenAI video task snapshots", () => {
	beforeEach(() => useGenaiTasksStore.setState({ tasks: [] }));

	it("keeps the provider and model fixed while patching progress", () => {
		useGenaiTasksStore.getState().add({
			id: "client-1",
			kind: "video",
			status: "queued",
			provider: "minimax-h3",
			model: "MiniMax-H3",
			prompt: "night market",
			aspectRatio: "16:9",
			resolution: "2K",
			durationSeconds: 5,
			createdAt: 1,
			updatedAt: 1,
		});
		useGenaiTasksStore.getState().patch("client-1", {
			status: "running",
			providerTaskId: "mm-1",
		});

		expect(useGenaiTasksStore.getState().tasks[0]).toMatchObject({
			provider: "minimax-h3",
			model: "MiniMax-H3",
			providerTaskId: "mm-1",
			status: "running",
		});
	});
});
