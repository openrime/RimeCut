const OPEN_THINK_TAG = "<think>";
const CLOSE_THINK_TAG = "</think>";

export function parseThinkingContent(
	content: string | undefined,
	isStreaming = false,
): { thinking: string | null; body: string } {
	if (!content) return { thinking: null, body: "" };

	if (content.startsWith(OPEN_THINK_TAG)) {
		const closeIndex = content.indexOf(CLOSE_THINK_TAG, OPEN_THINK_TAG.length);
		if (closeIndex === -1) {
			return {
				thinking: content.slice(OPEN_THINK_TAG.length).trim(),
				body: "",
			};
		}

		return {
			thinking: content.slice(OPEN_THINK_TAG.length, closeIndex).trim(),
			body: content.slice(closeIndex + CLOSE_THINK_TAG.length).trim(),
		};
	}

	if (isStreaming && OPEN_THINK_TAG.startsWith(content)) {
		return { thinking: null, body: "" };
	}

	return { thinking: null, body: content };
}
