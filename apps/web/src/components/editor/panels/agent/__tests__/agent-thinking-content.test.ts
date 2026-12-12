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
});
