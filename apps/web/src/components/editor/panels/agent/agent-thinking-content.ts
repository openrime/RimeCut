const OPEN_THINK_TAG = "<think>";
const CLOSE_THINK_TAG = "</think>";

function isStrictPrefixOfOpenTag(value: string): boolean {
	return (
		value.length > 0 &&
		value.length < OPEN_THINK_TAG.length &&
		OPEN_THINK_TAG.startsWith(value)
	);
}

export function parseThinkingContent(
	content: string | undefined,
	isStreaming = false,
): { thinking: string | null; body: string } {
	if (!content) return { thinking: null, body: "" };

	const leadingTrimmed = content.trimStart();
	if (!leadingTrimmed) return { thinking: null, body: content };

	if (!leadingTrimmed.startsWith(OPEN_THINK_TAG)) {
		if (isStreaming && isStrictPrefixOfOpenTag(leadingTrimmed)) {
			return { thinking: null, body: "" };
		}
		return { thinking: null, body: content };
	}

	const thinkingBlocks: string[] = [];
	let sawThinkBlock = false;
	let cursor = content.length - leadingTrimmed.length;

	while (cursor < content.length) {
		while (cursor < content.length && /\s/.test(content[cursor] ?? "")) {
			cursor++;
		}
		const remaining = content.slice(cursor);
		if (!remaining) break;

		if (!remaining.startsWith(OPEN_THINK_TAG)) {
			if (isStreaming && isStrictPrefixOfOpenTag(remaining)) {
				return {
					thinking: sawThinkBlock ? thinkingBlocks.join("\n\n") : null,
					body: "",
				};
			}
			return {
				thinking: sawThinkBlock ? thinkingBlocks.join("\n\n") : null,
				body: remaining.trim(),
			};
		}

		sawThinkBlock = true;
		const blockStart = cursor + OPEN_THINK_TAG.length;
		const closeIndex = content.indexOf(CLOSE_THINK_TAG, blockStart);
		if (closeIndex === -1) {
			const unclosed = content.slice(blockStart).trim();
			if (unclosed) thinkingBlocks.push(unclosed);
			return {
				thinking: thinkingBlocks.join("\n\n"),
				body: "",
			};
		}

		const blockText = content.slice(blockStart, closeIndex).trim();
		if (blockText) thinkingBlocks.push(blockText);
		cursor = closeIndex + CLOSE_THINK_TAG.length;
	}

	return {
		thinking: sawThinkBlock ? thinkingBlocks.join("\n\n") : null,
		body: "",
	};
}
