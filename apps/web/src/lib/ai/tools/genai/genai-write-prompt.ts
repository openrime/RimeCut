import type { AgentTool } from "rimeagent";
import { REMOTE_WRITE_ANNOTATIONS } from "../annotations";
import { writeSeedancePrompt } from "@/lib/genai/prompt-enhance";

/**
 * `genai_write_prompt` — LLM writes/refines a structured video prompt for the
 * selected GenAI video provider (Seedance or MiniMax H3). Handy when the agent
 * has a short intent and wants to seed the user's Prompt textarea or feed
 * directly into `genai_generate_video`.
 *
 * Does NOT call any video provider. Uses whatever LLM the user has configured
 * in Agent Settings.
 */
export function createGenaiWritePromptTool(): AgentTool {
	return {
		name: "genai_write_prompt",
		annotations: REMOTE_WRITE_ANNOTATIONS,
		description:
			"Author or refine a structured video prompt using the currently " +
			"configured Agent LLM. Pass either `intent` (write from scratch) or " +
			"`existingPrompt` (refine). Returns the finished text — pass it into " +
			"genai_generate_video's `prompt` argument.",
		parameters: {
			type: "object",
			properties: {
				intent: {
					type: "string",
					description: "One-liner idea, e.g. 'cyberpunk night market opening'.",
				},
				existingPrompt: {
					type: "string",
					description: "Existing prompt to refine.",
				},
				durationSeconds: {
					type: "number",
					description: "Video duration in seconds (4, 5, 8, 10, 12, or 15).",
				},
				aspectRatio: {
					type: "string",
					description: "'16:9', '9:16', '1:1', or '2.35:1'.",
				},
			},
			required: ["durationSeconds", "aspectRatio"],
		},
		async execute(args) {
			const intent = args.intent as string | undefined;
			const existingPrompt = args.existingPrompt as string | undefined;
			if (!intent?.trim() && !existingPrompt?.trim()) {
				return {
					success: false,
					message: "Provide `intent` or `existingPrompt`.",
				};
			}

			const durationSeconds = args.durationSeconds as number;
			const aspectRatio = args.aspectRatio as string;
			if (!Number.isFinite(durationSeconds) || !aspectRatio) {
				return {
					success: false,
					message: "Missing or invalid durationSeconds / aspectRatio.",
				};
			}

			try {
				const text = await writeSeedancePrompt({
					intent: intent?.trim(),
					existingPrompt: existingPrompt?.trim(),
					durationSeconds,
					aspectRatio,
				});
				return {
					success: true,
					message: text,
					data: { prompt: text },
				};
			} catch (err) {
				return {
					success: false,
					message:
						err instanceof Error ? err.message : "Prompt writing failed.",
				};
			}
		},
	};
}
