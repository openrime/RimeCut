import { describe, expect, it } from "bun:test";
import {
	isTerminalVideoTaskStatus,
	VIDEO_TASK_TERMINAL_STATUSES,
} from "../video/types";

describe("normalized video task states", () => {
	it("exposes exactly the three terminal states", () => {
		expect(VIDEO_TASK_TERMINAL_STATUSES).toEqual([
			"succeeded",
			"failed",
			"cancelled",
		]);
	});

	it("does not treat queued or running as terminal", () => {
		expect(isTerminalVideoTaskStatus("queued")).toBe(false);
		expect(isTerminalVideoTaskStatus("running")).toBe(false);
		expect(isTerminalVideoTaskStatus("succeeded")).toBe(true);
	});
});
