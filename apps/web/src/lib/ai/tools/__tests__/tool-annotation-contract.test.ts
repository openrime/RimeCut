import { describe, expect, test } from "bun:test";
import {
	assembleAgentTools,
	isHostToolUndoable,
	asDurableTool,
} from "@/lib/ai/agent-runtime";
import { SkillRegistry } from "rimeagent";
import { adaptPluginSkill } from "@/lib/ai/skills";
import { trackingFeatureModule } from "@rimecut/plugin-tracking";
import { assertToolAnnotationContract } from "@/lib/ai/tools/tool-annotation-contract";

/**
 * Host gate from rimeagent's tests/contract/tool-annotation-contract.ts
 * (vendored: not exported from the npm package at the pinned SHA).
 * Every tool the runtime can schedule — built-in, skill-owned, and
 * plugin-contributed — must declare a complete, self-consistent policy.
 */
describe("tool annotation contract", () => {
	test("host Undo distinguishes editing operations from scene navigation and non-inserting retries", async () => {
		assembleAgentTools();
		for (const handler of trackingFeatureModule.getHandlers?.() ?? []) {
			if (handler.point === "ai.skills") {
				for (const skill of await handler.handle(undefined)) {
					SkillRegistry.register(adaptPluginSkill(skill));
				}
			}
		}
		for (const action of ["create", "rename", "reorder", "remove"])
			expect(
				isHostToolUndoable("manage_scene", JSON.stringify({ action })),
			).toBe(true);
		for (const action of ["list", "activate", "invalid"])
			expect(
				isHostToolUndoable("manage_scene", JSON.stringify({ action })),
			).toBe(false);
		expect(isHostToolUndoable("manage_scene", "invalid json")).toBe(false);
		expect(isHostToolUndoable("set_tracking_settings")).toBe(true);
		expect(isHostToolUndoable("manage_tracking_target")).toBe(true);
		expect(isHostToolUndoable("get_tracking_settings")).toBe(false);
		expect(
			isHostToolUndoable("retry_genai_task", "{}", {
				success: true,
				message: "inserted",
				data: { mediaId: "generated" },
			}),
		).toBe(true);
		expect(
			isHostToolUndoable("retry_genai_task", "{}", {
				success: true,
				message: "generated only",
			}),
		).toBe(false);
		expect(isHostToolUndoable("cancel_genai_task")).toBe(false);
		expect(isHostToolUndoable("manage_genai_reference")).toBe(false);
		const tool = assembleAgentTools().find(
			(entry) => entry.name === "manage_scene",
		);
		if (!tool) throw new Error("scene tool missing");
		expect(asDurableTool(tool)).not.toHaveProperty("hostUndoable");
	});
	test("every registered agent tool declares complete execution policy", () => {
		const tools = assembleAgentTools();
		expect(tools.length).toBeGreaterThan(30);
		expect(() => assertToolAnnotationContract(tools)).not.toThrow();
	});

	test("approval-gated tools are serial and non-read-only", () => {
		const tools = assembleAgentTools();
		const gated = tools.filter((t) => t.annotations?.requiresApproval === true);
		// Destructive, external-side-effect and user-file operations require approval.
		expect(gated.map((t) => t.name).sort()).toEqual([
			"cancel_genai_task",
			"delete_elements",
			"edit_track",
			"genai_generate_image",
			"genai_generate_video",
			"import_media",
			"manage_custom_luts",
			"manage_network_source",
			"manage_project_file",
			"manage_scene",
			"remove_media",
			"retry_genai_task",
			"save_as_template",
			"save_snapshot",
			"start_export",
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
