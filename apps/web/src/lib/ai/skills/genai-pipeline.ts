import type { AgentSkill } from "rimeagent";

export const genaiPipelineSkill: AgentSkill = {
	id: "genai-pipeline",
	name: "GenAI Pipeline (Prompt / Image / Video)",
	description:
		"Knowledge and tools for the GenAI pipeline: write structured video prompts, " +
		"generate reference images (gpt-image-1), and generate video clips with " +
		"Seedance or MiniMax H3 that land as project MediaAssets on the timeline. BYOK.",
	toolRefs: [
		"genai_generate_video",
		"genai_generate_image",
		"genai_write_prompt",
	],
	promptLayers: [
		{
			id: "skill-genai-pipeline",
			priority: 37,
			content: `## GenAI Pipeline Skill (Prompt / Image / Video)
- 面板位置: Assets Panel 的 GenAI tab. Video provider 可选 Seedance 或 MiniMax H3; 两个 provider 的 token 在 settings 中分开配置.
- 若任何工具返回 "API token is not set", 停止, 让用户在 GenAI tab settings 里配置对应 provider token. 不要重试.

## 常见工作流
1. 用户已经写好 prompt + 有 references -> 直接 genai_generate_video.
2. 用户只给一句话意图 + 没有 references -> 可选 genai_generate_image 造参考图, genai_write_prompt 写结构化 prompt, 再 genai_generate_video.
3. 用户已经写好 prompt, 但想加参考图 -> genai_generate_image -> genai_generate_video.

## Provider 选择
- 未显式传 provider 时, genai_generate_video 使用 GenAI 面板当前默认视频模型.
- 可显式传 provider: "seedance" 或 "minimax-h3".
- Seedance 更适合既有 Ark 工作流; MiniMax H3 支持 4-15 秒、768P/2K、T2V/I2V/reference 模式.
- MiniMax H3 的 first_frame / last_frame 模式不能与 reference_image/reference_video/reference_audio 混用.

## Prompt 规则
- Seedance prompt 仍推荐四段: 【风格】/【时间轴】/【声音】/【参考】.
- MiniMax H3 可直接用自然语言 prompt; 也可以使用结构化 prompt.
- 图片生成 n 参数保守用 n=1, 除非用户明确要多个变体.

## 花钱边界
- genai_generate_video 和 genai_generate_image 都标注 annotations.requiresApproval=true.
- 不要在一个 turn 里连发多次生成. 一次失败先读 errorMessage 再决定.

## 生成物落地
- 视频: 自动进 Media library + 时间线. data.mediaId 是新 asset 的 id.
- 图片: 只进 Media library, 可作为 genai_generate_video references.

## 与其他 skill 的边界
- 音频/配乐 不走这里 -> Sounds tab (Freesound).
- 视频后期 (裁剪 / 分割 / 特效 / 转场) 生成完成后交给 clip-editing / effects-color / transitions skill.`,
		},
	],
};
