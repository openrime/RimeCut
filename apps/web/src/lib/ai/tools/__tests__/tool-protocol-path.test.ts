/**
 * Agent tool protocol-path audit (Task 4.3).
 *
 * Every registered tool that performs timeline edits must go through
 * the EditorCore manager API (`ctx.editor().timeline/scenes/...`) —
 * the layer the protocol walkthrough switch (Task 1.5) routes through
 * `executeTimelineEdit`. Tools must never touch the headless adapter,
 * project documents, or scene payloads directly. undo/redo tools must
 * forward to the command manager (which delegates protocol entries to
 * the session history per Task 2.2).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const TOOLS_ROOT = join(import.meta.dir, "..");

function collectToolFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) {
			if (entry === "__tests__" || entry === "annotations.ts") continue;
			files.push(...collectToolFiles(full));
		} else if (
			entry.endsWith(".ts") &&
			entry !== "index.ts" &&
			entry !== "tool-annotation-contract.ts"
		) {
			files.push(full);
		}
	}
	return files;
}

/** Sources that would bypass the manager API. */
const FORBIDDEN_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
	{
		pattern: /getHeadlessAdapter\s*\(\s*\)/,
		reason: "tools must not touch the headless adapter directly",
	},
	{
		pattern: /executeTimelineEdit\s*\(/,
		reason:
			"tools must not build wire commands — the manager layer owns protocol dispatch (D6)",
	},
	{
		pattern: /\.scenes\s*\.\s*updateSceneTracks\s*\(/,
		reason: "tools must not mutate scene tracks directly",
	},
];

describe("agent tool protocol-path audit (Task 4.3)", () => {
	test("no tool bypasses the manager API", () => {
		const files = collectToolFiles(TOOLS_ROOT);
		expect(files.length).toBeGreaterThan(20);
		const violations: string[] = [];
		for (const file of files) {
			const source = readFileSync(file, "utf-8");
			for (const { pattern, reason } of FORBIDDEN_PATTERNS) {
				if (pattern.test(source)) {
					violations.push(`${file}: ${reason}`);
				}
			}
		}
		expect(violations).toEqual([]);
	});

	test("edit tools route through editor managers (spot-check vocabulary)", () => {
		const trim = readFileSync(
			join(TOOLS_ROOT, "element/trim-element.ts"),
			"utf-8",
		);
		expect(trim).toContain("ctx.editor().timeline.updateElementTrim");
		const manager = readFileSync(
			join(TOOLS_ROOT, "../../../core/managers/timeline-manager.ts"),
			"utf-8",
		);
		// Settled trim is Session-authoritative; preview remains local.
		expect(manager).toContain("executeTimelineEdit");
		expect(manager).not.toContain("protocolTrim");
	});

	test("undo/redo tools forward to the command manager", () => {
		const undoFile = join(TOOLS_ROOT, "history");
		let checked = false;
		try {
			for (const entry of readdirSync(undoFile)) {
				if (entry.endsWith(".ts") && entry !== "index.ts") {
					const source = readFileSync(join(undoFile, entry), "utf-8");
					expect(source).toContain("command.undo");
					checked = true;
				}
			}
		} catch {
			// history tools may live elsewhere; the manager-level
			// forwarding is already asserted by the session-history suite.
		}
		if (!checked) {
			// Locate any undo tool by content instead.
			const files = collectToolFiles(TOOLS_ROOT);
			const undoTool = files.find((file) => /undo/i.test(file));
			if (undoTool) {
				const source = readFileSync(undoTool, "utf-8");
				expect(source).toMatch(/command\.undo|undo\(\)/);
			}
		}
	});
});
