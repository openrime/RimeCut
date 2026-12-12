// Side-effect import: registers the Vercel AI SDK backend before any
// streamChatCompletion call in this module.
import "@/lib/ai/llm-backend";
import { streamChatCompletion } from "rimeagent";
import { useAISettingsStore } from "@/stores/ai-settings-store";

/**
 * Prompt-enhance helper for the GenAI tab. Reuses the Agent's currently
 * configured LLM (whatever the user picked in Agent Settings — OpenAI /
 * DeepSeek / Anthropic / custom). No separate provider here in the minimum
 * implementation; users only ever configure one LLM key for both the Agent
 * chat and this button.
 *
 * Two entry points:
 * - `writeSeedancePrompt` — from a short intent, produce a structured
 *   Seedance 2.0 prompt (【风格】【时间轴】【声音】【参考】).
 * - `writeImagePrompt` — from a short intent, produce a concise
 *   image-generation prompt suitable for `gpt-image-1`.
 *
 * Both return the accumulated text; streaming is consumed internally.
 */

const SEEDANCE_SYSTEM = `你是 Seedance 2.0 结构化提示词专家。用户给出一个粗略意图或部分骨架, 请重写为完整的四段结构化 prompt:

【风格】(风格 + 秒数 + 画幅 + 氛围)
【时间轴】(按秒切分, 每段一行: 镜头 + 画面 + 动作 + 特效)
【声音】(配乐 + 音效 + 对白)
【参考】(用户已提供的 references 请编排在这里, 用 @图片N / @视频N / @音频N 语法)

规则:
- 保持用户传入的 durationSeconds 和 aspectRatio 一致.
- Seedance 有世界知识, 不写每帧过度细节.
- 版权规避: 涉及知名 IP 用 "Figure 1" / "Figure 2".
- 真人脸部素材不支持.

返回**纯 prompt 文本**, 不要 JSON, 不要 markdown 三反引号, 不要解释.`;

const IMAGE_SYSTEM = `You write concise, vivid image-generation prompts for gpt-image-1. Given the user's short intent, produce ONE prompt (max 400 chars) that includes: subject, environment, lighting, mood, artistic style, and aspect-ratio hint. Return pure text, no JSON, no code fences.`;

async function runLLM({
	systemPrompt,
	userMessage,
	signal,
}: {
	systemPrompt: string;
	userMessage: string;
	signal?: AbortSignal;
}): Promise<string> {
	const config = useAISettingsStore.getState().getConfigForRole("director");
	if (!config.apiKey.trim()) {
		throw new Error(
			"No LLM configured. Set your Agent LLM API key in Agent Settings first.",
		);
	}

	let accumulated = "";
	for await (const chunk of streamChatCompletion(
		{
			baseUrl: config.baseUrl,
			apiKey: config.apiKey,
			model: config.model,
			provider: config.provider,
		},
		[
			{ role: "system", content: systemPrompt },
			{ role: "user", content: userMessage },
		],
		signal,
	)) {
		if (chunk.type === "content_delta") accumulated += chunk.delta;
		else if (chunk.type === "error") throw new Error(chunk.message);
		else if (chunk.type === "done") break;
	}
	return accumulated.trim();
}

export async function writeSeedancePrompt({
	intent,
	existingPrompt,
	durationSeconds,
	aspectRatio,
	signal,
}: {
	intent?: string;
	existingPrompt?: string;
	durationSeconds: number;
	aspectRatio: string;
	signal?: AbortSignal;
}): Promise<string> {
	const parts: string[] = [
		`durationSeconds: ${durationSeconds}`,
		`aspectRatio: ${aspectRatio}`,
	];
	if (intent) parts.push(`intent: ${intent}`);
	if (existingPrompt)
		parts.push(`existing prompt (refine, keep structure):\n${existingPrompt}`);
	return runLLM({
		systemPrompt: SEEDANCE_SYSTEM,
		userMessage: parts.join("\n"),
		signal,
	});
}

export async function writeImagePrompt({
	intent,
	signal,
}: {
	intent: string;
	signal?: AbortSignal;
}): Promise<string> {
	return runLLM({
		systemPrompt: IMAGE_SYSTEM,
		userMessage: intent,
		signal,
	});
}
