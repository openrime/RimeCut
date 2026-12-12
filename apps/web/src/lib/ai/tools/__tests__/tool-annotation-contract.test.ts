import { describe, expect, test } from "bun:test";
import { assembleAgentTools } from "@/lib/ai/agent-runtime";
import { assertToolAnnotationContract } from "@/lib/ai/tools/tool-annotation-contract";

/**
 * Host gate from rimeagent's tests/contract/tool-annotation-contract.ts
 * (vendored: not exported from the npm package at the pinned SHA).
 * Every tool the runtime can schedule — built-in, skill-owned, and
 * plugin-contributed — must declare a complete, self-consistent policy.
 */
describe("tool annotation contract", () => {
	test("every registered agent tool declares complete execution policy", () => {
		const tools = assembleAgentTools();
		expect(tools.length).toBeGreaterThan(30);
		expect(() => assertToolAnnotationContract(tools)).not.toThrow();
	});

	test("approval-gated tools are serial and non-read-only", () => {
		const tools = assembleAgentTools();
		const gated = tools.filter((t) => t.annotations?.requiresApproval === true);
		// delete_elements + genai_generate_video + genai_generate_image +
		// save_as_template
		expect(gated.map((t) => t.name).sort()).toEqual([
			"delete_elements",
			"genai_generate_image",
			"genai_generate_video",
			"save_as_template",
		]);
		for (const tool of gated) {
			expect(tool.annotations?.executionMode).toBe("serial");
			expect(tool.annotations?.readOnly).toBe(false);
		}
	});

	test("undo/redo never run in parallel", () => {
		const tools = assembleAgentTools();
		for (const name of ["undo", "redo"]) {
			const tool = tools.find((t) => t.name === name);
			expect(tool).toBeDefined();
			expect(tool?.annotations?.executionMode).toBe("serial");
			expect(tool?.annotations?.readOnly).toBe(false);
		}
	});
	test("seek is a serial playback write without project history semantics", () => {
		const tool = assembleAgentTools().find(
			(candidate) => candidate.name === "seek",
		);
		expect(tool?.annotations).toMatchObject({
			readOnly: false,
			destructive: false,
			idempotent: true,
			requiresApproval: false,
			executionMode: "serial",
		});
	});
});
