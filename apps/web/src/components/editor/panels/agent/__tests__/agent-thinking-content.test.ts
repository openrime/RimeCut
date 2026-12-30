import { describe, expect, test } from "bun:test";
import { parseThinkingContent } from "../agent-thinking-content";

describe("parseThinkingContent", () => {
	test("hides a leading thinking section while its closing tag is streaming", () => {
		expect(parseThinkingContent("<think>long private reasoning", true)).toEqual(
			{
				thinking: "long private reasoning",
				body: "",
			},
		);
	});

	test("keeps answer text hidden while the closing tag is incomplete", () => {
		expect(parseThinkingContent("<think>reasoning</thi", true)).toEqual({
			thinking: "reasoning</thi",
			body: "",
		});
	});

	test("shows answer text after the leading thinking section closes", () => {
		expect(
			parseThinkingContent("<think>reasoning</think>\n\nThe answer.", true),
		).toEqual({ thinking: "reasoning", body: "The answer." });
	});

	test("buffers a partial opening tag during streaming", () => {
		expect(parseThinkingContent("<thi", true)).toEqual({
			thinking: null,
			body: "",
		});
	});

	test("keeps an unclosed thinking section hidden after streaming ends", () => {
		expect(parseThinkingContent("<think>unfinished reasoning", false)).toEqual({
			thinking: "unfinished reasoning",
			body: "",
		});
	});

	test("does not reinterpret ordinary assistant content", () => {
		expect(parseThinkingContent("A regular answer.", true)).toEqual({
			thinking: null,
			body: "A regular answer.",
		});
	});

	test("merges multiple consecutive leading <think> blocks without leaking thought titles into answer body", () => {
		const content =
			"<think>Inspecting clip projection</think><think>**Setting Little Planet mode**</think>片段已裁成 15 秒。当前素材处于 ERP 展开模式。";
		expect(parseThinkingContent(content, false)).toEqual({
			thinking: "Inspecting clip projection\n\n**Setting Little Planet mode**",
			body: "片段已裁成 15 秒。当前素材处于 ERP 展开模式。",
		});
	});

	test("withholds a partial second <think> opening tag during streaming", () => {
		expect(
			parseThinkingContent("<think>First step</think>\n<thi", true),
		).toEqual({
			thinking: "First step",
			body: "",
		});
		expect(
			parseThinkingContent("<think>First step</think>\n<think>Second", true),
		).toEqual({
			thinking: "First step\n\nSecond",
			body: "",
		});
	});

	test("parses leading <think> blocks preceded by whitespace", () => {
		expect(
			parseThinkingContent(
				"\n  <think>Leading whitespace</think>\nAnswer",
				false,
			),
		).toEqual({
			thinking: "Leading whitespace",
			body: "Answer",
		});
	});
});
