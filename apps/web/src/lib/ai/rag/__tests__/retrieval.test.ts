import { describe, expect, test } from "bun:test";
import {
	buildRagContext,
	buildErrorRecoveryContext,
	_testHelpers,
} from "../retrieval";
import type { RetrievalConfig, ToolFailure } from "../retrieval";

const {
	tokenize,
	expandSynonyms,
	scoreMatch,
	retrieveWorkflows,
	retrieveErrorFixes,
	retrieveSkillContext,
	retrieveDomainGuides,
	retrieveToolGuides,
	retrieveFewShotExamples,
} = _testHelpers;

// ============================================================
// Tokenizer
// ============================================================
describe("tokenize", () => {
	test("splits English words and lowercases", () => {
		const tokens = tokenize("Add a transition");
		expect(tokens).toContain("add");
		expect(tokens).toContain("transition");
	});

	test("filters out stop words", () => {
		const tokens = tokenize("请帮我加一个转场");
		expect(tokens).not.toContain("请");
		expect(tokens).not.toContain("帮我");
	});

	test("generates CJK bigrams for long tokens", () => {
		const tokens = tokenize("背景音乐");
		expect(tokens).toContain("背景音乐");
		expect(tokens).toContain("背景");
		expect(tokens).toContain("景音");
		expect(tokens).toContain("音乐");
	});

	test("handles empty input", () => {
		expect(tokenize("")).toEqual([]);
		expect(tokenize("   ")).toEqual([]);
	});

	test("removes punctuation", () => {
		const tokens = tokenize('add_text(content: "hello")');
		expect(tokens).toContain("add_text");
		expect(tokens).toContain("content");
		expect(tokens).toContain("hello");
	});
});

// ============================================================
// Synonym Expansion
// ============================================================
describe("expandSynonyms", () => {
	test("expands known synonyms", () => {
		const expanded = expandSynonyms(["转场"]);
		expect(expanded).toContain("转场");
		expect(expanded).toContain("过渡");
		expect(expanded).toContain("衔接");
	});

	test("expands from synonym to canonical", () => {
		const expanded = expandSynonyms(["caption"]);
		expect(expanded).toContain("字幕");
		expect(expanded).toContain("subtitle");
	});

	test("passes through unknown tokens unchanged", () => {
		const expanded = expandSynonyms(["foobar123"]);
		expect(expanded).toContain("foobar123");
		expect(expanded).toHaveLength(1);
	});
});

// ============================================================
// Score Matching
// ============================================================
describe("scoreMatch", () => {
	test("exact match scores highest", () => {
		const score = scoreMatch(["transition", "fade"], ["transition"]);
		expect(score).toBe(3);
	});

	test("partial match scores lower", () => {
		const score = scoreMatch(["transition"], ["trans"]);
		expect(score).toBe(1);
	});

	test("no match scores zero", () => {
		const score = scoreMatch(["transition"], ["audio"]);
		expect(score).toBe(0);
	});
});

// ============================================================
// Workflow Retrieval
// ============================================================
describe("retrieveWorkflows", () => {
	test("retrieves transition workflows for Chinese query", () => {
		const results = retrieveWorkflows("加一个转场效果");
		expect(results.length).toBeGreaterThan(0);
		expect(results.some((w) => w.category === "transition")).toBe(true);
	});

	test("retrieves with category filter", () => {
		const results = retrieveWorkflows("添加视频", 5, "composition");
		for (const w of results) {
			expect(w.category).toBe("composition");
		}
	});

	test("respects maxResults", () => {
		const results = retrieveWorkflows("transition fade", 1);
		expect(results.length).toBeLessThanOrEqual(1);
	});

	test("returns empty for irrelevant query", () => {
		const results = retrieveWorkflows("xyzzy123");
		expect(results).toHaveLength(0);
	});
});

// ============================================================
// Error Fix Retrieval
// ============================================================
describe("retrieveErrorFixes", () => {
	test("finds element-not-found by regex", () => {
		const fixes = retrieveErrorFixes(["Element not found: abc123"]);
		expect(fixes.length).toBeGreaterThan(0);
		expect(fixes[0].id).toBe("err-element-not-found");
	});

	test("finds overlap by keyword", () => {
		const fixes = retrieveErrorFixes(["Would overlap with existing"]);
		expect(fixes.length).toBeGreaterThan(0);
		expect(fixes.some((f) => f.id === "err-overlap-conflict")).toBe(true);
	});

	test("returns empty for unknown error", () => {
		const fixes = retrieveErrorFixes([
			"Something totally new and unprecedented",
		]);
		expect(fixes).toHaveLength(0);
	});

	test("prioritizes by frequency", () => {
		const fixes = retrieveErrorFixes([
			"Element not found",
			"duration must be positive",
		]);
		if (fixes.length >= 2) {
			expect(
				fixes[0].frequency === "very-common" || fixes[0].frequency === "common",
			).toBe(true);
		}
	});
});

// ============================================================
// Skill Context Retrieval
// ============================================================
describe("retrieveSkillContext", () => {
	test("returns skill info for transition query", () => {
		const parts = retrieveSkillContext("add a transition dissolve", "general");
		expect(parts.length).toBeGreaterThan(0);
		expect(parts.some((p) => p.includes("Skill:"))).toBe(true);
	});

	test("returns debug-specific content for debug contextType", () => {
		const parts = retrieveSkillContext("transition dissolve", "debug");
		const hasGotchas = parts.some((p) => p.includes("Gotchas"));
		const hasApiRef = parts.some((p) => p.includes("API Quick Reference"));
		expect(hasGotchas || hasApiRef).toBe(true);
	});

	test("returns nothing for design contextType", () => {
		const parts = retrieveSkillContext("transition", "design");
		expect(parts).toHaveLength(0);
	});
});

// ============================================================
// Domain Guide Retrieval
// ============================================================
describe("retrieveDomainGuides", () => {
	test("finds transition guide", () => {
		const guides = retrieveDomainGuides("which transition should I use");
		expect(guides.length).toBeGreaterThan(0);
	});

	test("finds audio mixing guide", () => {
		const guides = retrieveDomainGuides("what volume for background music");
		expect(guides.length).toBeGreaterThan(0);
		expect(guides.some((g) => g.id === "guide-audio-mixing")).toBe(true);
	});
});

// ============================================================
// Tool Guide Retrieval
// ============================================================
describe("retrieveToolGuides", () => {
	test("finds element tools for clip query", () => {
		const tools = retrieveToolGuides("split a video clip");
		expect(tools.length).toBeGreaterThan(0);
	});

	test("finds transition tools", () => {
		const tools = retrieveToolGuides("fade transition");
		expect(tools.some((t) => t.name === "Transitions")).toBe(true);
	});
});

// ============================================================
// Few-Shot Example Retrieval
// ============================================================
describe("retrieveFewShotExamples", () => {
	test("finds transition example", () => {
		const parts = retrieveFewShotExamples("add a transition");
		expect(parts.length).toBeGreaterThan(0);
		expect(parts.some((p) => p.includes("Example:"))).toBe(true);
	});

	test("finds PIP example for Chinese query", () => {
		const parts = retrieveFewShotExamples("画中画效果");
		expect(parts.length).toBeGreaterThan(0);
	});

	test("returns empty for unrelated query", () => {
		const parts = retrieveFewShotExamples("xyzzy");
		expect(parts).toHaveLength(0);
	});
});

// ============================================================
// buildRagContext Integration
// ============================================================
describe("buildRagContext", () => {
	test("returns non-empty for a typical editing query", () => {
		const result = buildRagContext("帮我在两个片段之间加一个转场");
		expect(result.length).toBeGreaterThan(0);
		expect(result).toContain("References");
	});

	test("includes error diagnosis when failedTools provided", () => {
		const result = buildRagContext("fix this", {
			contextType: "general",
			failedTools: ["add_transition: Element not found"],
		});
		expect(result).toContain("Error Diagnosis");
	});

	test("includes timeline snapshot when provided", () => {
		const result = buildRagContext("adjust the clip", {
			timelineState: "Main Track: [clip1 0-5s] [clip2 5-10s]",
		});
		expect(result).toContain("Timeline Structure");
	});

	test("deduplicates workflows across L0.1 and L3", () => {
		const result = buildRagContext("添加一个cross dissolve转场效果");
		const crossFadeCount = (result.match(/Cross-Fade Between Two Clips/g) || [])
			.length;
		expect(crossFadeCount).toBeLessThanOrEqual(1);
	});

	test("includes few-shot examples when relevant", () => {
		const result = buildRagContext("给视频加一个慢动作效果");
		if (result.includes("Successful Tool Sequences")) {
			expect(result).toContain("Example:");
		}
	});

	test("returns empty for completely irrelevant query", () => {
		const result = buildRagContext("xyzzy123nonsense");
		expect(result).toBe("");
	});

	test("respects token budget", () => {
		const result = buildRagContext(
			"请帮我做一个完整的视频项目，包含转场、字幕、音乐、特效、调色、关键帧动画",
		);
		expect(result.length).toBeLessThanOrEqual(16000 + 20);
	});
});

// ============================================================
// buildErrorRecoveryContext
// ============================================================
describe("buildErrorRecoveryContext", () => {
	test("returns empty for no failures", () => {
		expect(buildErrorRecoveryContext([])).toBe("");
	});

	test("includes recovery instructions for known error", () => {
		const failures: ToolFailure[] = [
			{ toolName: "split_element", errorMessage: "Element not found: abc" },
		];
		const result = buildErrorRecoveryContext(failures);
		expect(result).toContain("RECOVERY INSTRUCTIONS");
		expect(result).toContain("split_element");
	});

	test("falls back to generic recovery for unknown error", () => {
		const failures: ToolFailure[] = [
			{ toolName: "custom_tool", errorMessage: "Some brand new error" },
		];
		const result = buildErrorRecoveryContext(failures);
		expect(result).toContain("get_timeline");
	});

	test("respects token budget", () => {
		const failures: ToolFailure[] = Array.from({ length: 10 }, (_, i) => ({
			toolName: `tool_${i}`,
			errorMessage: `Error ${i}: ${"x".repeat(200)}`,
		}));
		const result = buildErrorRecoveryContext(failures);
		expect(result.length).toBeLessThanOrEqual(6000 + 20);
	});
});
