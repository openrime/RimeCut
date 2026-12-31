import {
	SWITCH_ROLE_TOOL_NAME,
	type AgentLLMConfig,
	type AgentSkill,
	type ContextSummary,
	type PromptLayer,
	type SummarizeContextInput,
	type ToolDefinition,
} from "rimeagent";

const DEFAULT_TIMELINE_MAX_TOKENS = 2000;
const DEFAULT_FILTERED_TOOLS_MAX_TOKENS = 4000;
const DEFAULT_CATALOG_MAX_CHARS = 2000;
const CHARS_PER_TOKEN = 4;

const SUMMARY_GOAL_MAX_CHARS = 200;
const SUMMARY_ITEM_MAX_CHARS = 120;
const USER_REQUEST_PREFIX = "User request: ";
const SUMMARY_LIMITS = {
	constraints: 8,
	completedWork: 10,
	decisions: 5,
	failedTools: 6,
	openQuestions: 4,
	nextSteps: 4,
	references: 6,
} as const;

const DOMAIN_SYNONYMS: Record<string, readonly string[]> = {
	全景: ["panorama", "360", "sphere", "avm", "erp", "little-planet", "dewarp"],
	小行星: ["panorama", "little-planet", "planet-reveal", "planet-retreat"],
	运镜: ["movement", "panorama", "orbit", "reveal", "retreat", "sky-flip"],
	防抖: ["stabilization", "stabilizer", "gyro", "horizon", "rolling", "smooth"],
	稳定: ["stabilization", "stabilizer", "gyro", "smooth"],
	跟踪: ["tracking", "tracker", "marker", "region", "bake"],
	追踪: ["tracking", "tracker", "marker", "region", "bake"],
	关键帧: ["keyframe", "animation", "bezier", "curve", "retime"],
	动画: ["keyframe", "animation", "bezier", "curve", "motion"],
	转场: ["transition", "dissolve", "fade", "wipe"],
	过渡: ["transition", "dissolve", "fade"],
	文字: ["text", "title", "caption", "subtitle", "font"],
	字幕: ["subtitle", "caption", "transcription", "text", "srt"],
	标题: ["title", "text", "lower-third", "packaging"],
	音频: ["audio", "volume", "sound", "music", "mixing", "bgm"],
	音量: ["audio", "volume", "db", "loudness", "muted"],
	音效: ["sound", "freesound", "audio", "sfx"],
	配乐: ["audio", "music", "bgm", "sound"],
	调色: ["color", "lut", "grading", "effects", "aces", "cst"],
	滤镜: ["effect", "lut", "color", "filter"],
	特效: ["effect", "effects", "mask", "blur", "glow"],
	蒙版: ["mask", "masks", "shape", "cutout"],
	剪切: ["clip", "split", "trim", "cut", "editing"],
	剪辑: ["clip", "editing", "split", "trim", "move", "pacing"],
	分割: ["split", "clip", "editing"],
	裁切: ["trim", "clip", "editing"],
	变速: ["speed", "retime", "slow", "fast", "clip"],
	慢动作: ["speed", "retime", "clip"],
	模板: ["template", "packaging", "intro", "outro", "lower-third"],
	片头: ["intro", "template", "packaging"],
	片尾: ["outro", "template", "packaging"],
	导出: ["export", "delivery", "render", "codec", "bitrate", "mp4"],
	渲染: ["export", "render", "delivery"],
	生成: [
		"genai",
		"generate",
		"video",
		"image",
		"prompt",
		"seedance",
		"minimax",
	],
	生图: ["genai", "image", "generate", "prompt"],
	参考图: ["genai", "reference", "image"],
	贴纸: ["sticker", "stickers", "graphic"],
	仪表: ["gauge", "gauges", "telemetry"],
	搜索: ["web", "search", "lookup", "query", "online"],
	联网: ["web", "search", "online", "internet"],
	网页: ["web", "search", "online"],
	地理: [
		"gnss",
		"gps",
		"latitude",
		"longitude",
		"location",
		"landmark",
		"web",
		"search",
	],
	位置: [
		"gnss",
		"gps",
		"latitude",
		"longitude",
		"location",
		"place",
		"web",
		"search",
	],
	地点: ["gnss", "gps", "location", "landmark", "address", "web", "search"],
	地标: ["gnss", "gps", "landmark", "location", "web", "search"],
	坐标: ["gnss", "gps", "latitude", "longitude", "coordinates"],
	经纬度: ["gnss", "gps", "latitude", "longitude"],
	海拔: ["gnss", "gps", "altitude", "elevation", "telemetry"],
	轨迹: ["gnss", "gps", "waypoints", "telemetry", "track"],
	质控: ["quality", "qc", "export"],
	粗剪: ["workflow", "rough", "editing"],
	精剪: ["workflow", "fine", "editing"],
};

const ROLE_SKILL_IDS: Record<string, readonly string[]> = {
	audio: ["audio-mixing"],
	design: ["effects-color", "color-science", "text-overlay"],
	editing: ["clip-editing", "transitions", "timeline-management"],
	packaging: ["packaging-design", "keyframe-animation"],
	story: ["project-workflow", "editing-theory"],
};

const ESSENTIAL_CORE_TOOLS: readonly string[] = [
	SWITCH_ROLE_TOOL_NAME,
	"get_timeline",
	"list_media",
	"get_project_state",
	"get_element_properties",
	"update_element",
	"undo",
	"redo",
];

const FALLBACK_CORE_TOOLS: readonly string[] = [
	"add_video",
	"add_audio",
	"add_text",
	"split_element",
	"trim_element",
	"move_element",
	"delete_elements",
	"seek",
	"add_track",
	"set_element_volume",
	"set_speed",
	"control_playback",
];

const ROLE_PRIORITY_TOOLS: Record<string, readonly string[]> = {
	audio: [
		"set_element_volume",
		"toggle_source_audio",
		"add_audio",
		"search_sound_effects",
		"add_sound_to_timeline",
		"start_transcription",
		"apply_transcription",
		"get_host_task",
		"cancel_host_task",
	],
	design: [
		"list_effects",
		"add_effect",
		"add_element_effect",
		"edit_clip_effect",
		"list_luts",
		"add_lut",
		"add_text",
		"set_text_animation",
		"add_graphic",
		"edit_graphic_params",
		"add_mask",
		"edit_mask",
	],
	editing: [
		"split_element",
		"trim_element",
		"move_element",
		"delete_elements",
		"duplicate_elements",
		"set_speed",
		"freeze_frame",
		"list_transitions",
		"add_transition",
		"edit_transition",
		"remove_transition",
		"set_transition_duration",
		"edit_track",
		"control_playback",
	],
	packaging: [
		"search_templates",
		"apply_template",
		"modify_template_params",
		"set_template_text",
		"list_replaceable_media",
		"replace_template_media",
		"add_text",
		"add_graphic",
		"add_mask",
		"batch_keyframes",
		"upsert_keyframe",
		"get_keyframes",
		"list_animatable_properties",
		"get_media_gnss",
		"web_search",
	],
	story: [
		"manage_scene",
		"edit_bookmark",
		"search_templates",
		"apply_template",
		"control_playback",
		"start_transcription",
		"import_subtitles",
		"get_media_gnss",
		"web_search",
	],
	director: [
		"add_video",
		"add_audio",
		"add_text",
		"split_element",
		"trim_element",
		"move_element",
		"delete_elements",
		"set_element_volume",
		"set_speed",
		"list_transitions",
		"add_transition",
		"list_effects",
		"add_element_effect",
		"list_luts",
		"add_lut",
		"search_templates",
		"apply_template",
		"batch_keyframes",
		"get_keyframes",
		"list_animatable_properties",
		"control_playback",
		"get_media_gnss",
		"web_search",
		"start_export",
		"get_host_task",
	],
	general: [
		"add_video",
		"add_audio",
		"add_text",
		"split_element",
		"trim_element",
		"move_element",
		"delete_elements",
		"set_element_volume",
		"set_speed",
		"list_transitions",
		"add_transition",
		"list_effects",
		"add_element_effect",
		"search_templates",
		"apply_template",
		"control_playback",
		"get_media_gnss",
		"web_search",
	],
};

function clipText(text: string, maxChars: number): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxChars) return normalized;
	return `${normalized.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function tokenizeQuery(text: string): string[] {
	const raw = text
		.toLowerCase()
		.replace(/[^\w\u4e00-\u9fff\u3040-\u30ff]+/g, " ")
		.split(/\s+/)
		.filter((token) => token.length > 0);
	const expanded = new Set<string>();
	const cjkPattern = /[\u4e00-\u9fff\u3040-\u30ff]/;
	for (const token of raw) {
		if (token.length >= 2) expanded.add(token);
		if (cjkPattern.test(token) && token.length > 2) {
			for (let i = 0; i <= token.length - 2; i++) {
				expanded.add(token.slice(i, i + 2));
			}
		}
	}
	for (const token of [...expanded]) {
		const synonyms = DOMAIN_SYNONYMS[token];
		if (synonyms) {
			for (const synonym of synonyms) expanded.add(synonym);
		}
	}
	return [...expanded];
}

function truncateCharsOnLineBoundary(
	text: string,
	maxChars: number,
	suffix: string,
): string {
	if (text.length <= maxChars) return text;
	const cutoff = Math.max(1, maxChars - suffix.length);
	const slice = text.slice(0, cutoff);
	const lastNewline = slice.lastIndexOf("\n");
	const prefix =
		lastNewline > Math.floor(cutoff * 0.5)
			? slice.slice(0, lastNewline)
			: slice;
	return `${prefix}${suffix}`;
}

/**
 * Resolve a conservative input/output context window for well-known hosted
 * model families when the caller did not specify `contextLength`. Local and
 * unrecognized models return `undefined` so rimeagent keeps its 32,768 default.
 */
export function resolveModelContextLength(
	config: Pick<AgentLLMConfig, "provider" | "model" | "contextLength">,
): number | undefined {
	if (
		typeof config.contextLength === "number" &&
		Number.isSafeInteger(config.contextLength) &&
		config.contextLength >= 2
	) {
		return config.contextLength;
	}
	if (config.provider === "local") return undefined;
	const normalized = config.model.trim().toLowerCase();
	if (!normalized) return undefined;
	const base = normalized.includes("/")
		? normalized.slice(normalized.lastIndexOf("/") + 1)
		: normalized;
	const modelId = base.split(":")[0] ?? base;

	// Explicit context-window suffixes in model names (e.g. moonshot-v1-128k).
	const suffixMatch = /(?:^|[-_/])(8k|16k|32k|64k|128k|200k|256k|1m)$/.exec(
		modelId,
	);
	if (suffixMatch) {
		const suffix = suffixMatch[1];
		if (suffix === "8k") return 8_192;
		if (suffix === "16k") return 16_384;
		if (suffix === "32k") return 32_768;
		if (suffix === "64k") return 64_000;
		if (suffix === "128k") return 128_000;
		if (suffix === "200k") return 200_000;
		if (suffix === "256k") return 256_000;
		if (suffix === "1m") return 128_000;
	}

	if (
		/^claude-(?:3(?:[.-]|$)|4(?:[.-]|$)|(?:sonnet|opus|haiku)-4(?:[.-]|$))/.test(
			modelId,
		)
	) {
		return 200_000;
	}
	if (
		/^(?:gpt-5|gpt-4\.5|gpt-4\.1|gpt-4o|gpt-4-turbo|o[134])(?:$|[.-])/.test(
			modelId,
		)
	) {
		return 128_000;
	}
	if (/^gemini-(?:1\.5|2|3)(?:$|[.-])/.test(modelId)) {
		return 128_000;
	}
	if (/^deepseek-(?:chat|reasoner|v3|r1)(?:$|[.-])/.test(modelId)) {
		return 64_000;
	}
	return undefined;
}

/**
 * Produce a compact always-present skill catalog instead of dumping every
 * registered skill's full prompt essay into every request.
 */
export function buildCompactSkillCatalogLayer(
	skills: readonly AgentSkill[],
): PromptLayer[] {
	if (skills.length === 0) return [];
	const lines = [
		"## Registered Skills (detailed guidance is injected on demand)",
	];
	for (const skill of skills) {
		const desc = clipText(skill.description, 100);
		lines.push(`- ${skill.name}: ${desc}`);
	}
	const content = truncateCharsOnLineBoundary(
		lines.join("\n"),
		DEFAULT_CATALOG_MAX_CHARS,
		"\n- ...",
	);
	return [{ id: "skill-catalog", priority: 34, content }];
}

/**
 * Select full skill prompt layers relevant to the current user request,
 * active role, failed tools, or timeline state, bounded to `maxTokens`.
 */
export function selectRelevantSkillPromptLayers(
	skills: readonly AgentSkill[],
	options: {
		userMessage: string;
		activeRoleId?: string;
		failedTools?: readonly string[];
		appState?: string;
		maxTokens?: number;
	},
): string {
	if (skills.length === 0) return "";
	const maxChars = (options.maxTokens ?? 1600) * CHARS_PER_TOKEN;
	const failedSet = new Set(options.failedTools ?? []);
	const roleSkills = new Set(
		options.activeRoleId ? (ROLE_SKILL_IDS[options.activeRoleId] ?? []) : [],
	);
	const queryTokens = tokenizeQuery(options.userMessage);
	const appState = options.appState ?? "";

	const scored = skills
		.map((skill) => {
			const layers = skill.promptLayers ?? [];
			if (layers.length === 0) return { skill, score: 0 };

			let score = 0;
			const toolNames = [
				...(skill.toolRefs ?? []),
				...(skill.tools?.map((tool) => tool.name) ?? []),
			];
			if (toolNames.some((name) => failedSet.has(name))) {
				score += 100;
			}
			if (roleSkills.has(skill.id)) {
				score += 10;
			}
			if (queryTokens.length > 0) {
				const haystack = [
					skill.id,
					skill.name,
					skill.description,
					...toolNames,
					...(skill.tools?.map((tool) => tool.description) ?? []),
				]
					.join(" ")
					.toLowerCase();
				for (const token of queryTokens) {
					if (haystack.includes(token)) {
						score += token.length >= 4 ? 3 : 2;
					}
				}
			}
			if (appState) {
				if (
					skill.id === "keyframe-animation" &&
					appState.includes("animation=")
				) {
					score += 2;
				}
				if (
					skill.id === "packaging-design" &&
					appState.includes("template-scene")
				) {
					score += 2;
				}
			}
			return { skill, score };
		})
		.filter((entry) => entry.score > 0)
		.sort((a, b) => b.score - a.score);

	if (scored.length === 0) return "";

	const seenLayerIds = new Set<string>();
	const parts: string[] = [];
	let usedChars = 0;

	for (const { skill } of scored) {
		const orderedLayers = [...(skill.promptLayers ?? [])].sort(
			(a, b) => a.priority - b.priority,
		);
		for (const layer of orderedLayers) {
			if (seenLayerIds.has(layer.id)) continue;
			seenLayerIds.add(layer.id);
			const separator = parts.length > 0 ? 2 : 0;
			if (usedChars + separator + layer.content.length <= maxChars) {
				parts.push(layer.content);
				usedChars += separator + layer.content.length;
			} else if (parts.length === 0) {
				const clipped = truncateCharsOnLineBoundary(
					layer.content,
					maxChars,
					"\n... (truncated)",
				);
				parts.push(clipped);
				return parts.join("\n\n");
			}
		}
	}
	return parts.join("\n\n");
}

/**
 * Bound dynamic timeline context for system-prompt injection while leaving the
 * explicit `get_timeline` tool's full snapshot untouched.
 */
export function boundTimelineContext(
	timelineText: string | null,
	maxTokens = DEFAULT_TIMELINE_MAX_TOKENS,
): string | null {
	if (!timelineText) return null;
	const maxChars = maxTokens * CHARS_PER_TOKEN;
	return truncateCharsOnLineBoundary(
		timelineText,
		maxChars,
		"\n... (timeline summary truncated for prompt budget; call get_timeline to inspect full timeline)",
	);
}

/**
 * Combine on-demand skill prompt layers with RAG references under one token
 * ceiling so prompt overhead stays bounded even on 32k context windows.
 */
export function combineSkillAndRagContext(
	skillContext: string,
	ragContext: string,
	maxTokens: number,
): string {
	const combined = [skillContext, ragContext]
		.map((part) => part.trim())
		.filter(Boolean)
		.join("\n\n");
	if (!combined) return "";
	return truncateCharsOnLineBoundary(
		combined,
		maxTokens * CHARS_PER_TOKEN,
		"\n... (truncated)",
	);
}

function appendUniqueBounded(
	target: string[],
	entry: string,
	maxItems: number,
): void {
	const trimmed = entry.trim();
	if (!trimmed) return;
	const existingIndex = target.indexOf(trimmed);
	if (existingIndex >= 0) target.splice(existingIndex, 1);
	target.push(trimmed);
	if (target.length > maxItems) {
		target.splice(0, target.length - maxItems);
	}
}

/**
 * Deterministic host context summarizer for rimeagent compaction. Carries
 * forward prior verified summaries and records only confirmed message/tool
 * entries from the compacted prefix, never fabricating host state or receipts.
 */
export function summarizeAgentContext(
	input: SummarizeContextInput,
): ContextSummary {
	input.signal?.throwIfAborted();
	const prev = input.previousSummary;

	const constraints: string[] = [];
	const completedWork: string[] = [];
	const decisions: string[] = [];
	const failedTools: string[] = [];
	const openQuestions: string[] = [];
	const nextSteps: string[] = [];
	const references: string[] = [];

	for (const item of prev?.constraints ?? []) {
		appendUniqueBounded(
			constraints,
			clipText(item, SUMMARY_ITEM_MAX_CHARS),
			SUMMARY_LIMITS.constraints,
		);
	}
	for (const item of prev?.completedWork ?? []) {
		appendUniqueBounded(
			completedWork,
			clipText(item, SUMMARY_ITEM_MAX_CHARS),
			SUMMARY_LIMITS.completedWork,
		);
	}
	for (const item of prev?.decisions ?? []) {
		appendUniqueBounded(
			decisions,
			clipText(item, SUMMARY_ITEM_MAX_CHARS),
			SUMMARY_LIMITS.decisions,
		);
	}
	for (const item of prev?.failedTools ?? []) {
		appendUniqueBounded(
			failedTools,
			clipText(item, SUMMARY_ITEM_MAX_CHARS),
			SUMMARY_LIMITS.failedTools,
		);
	}
	for (const item of prev?.openQuestions ?? []) {
		appendUniqueBounded(
			openQuestions,
			clipText(item, SUMMARY_ITEM_MAX_CHARS),
			SUMMARY_LIMITS.openQuestions,
		);
	}
	for (const item of prev?.nextSteps ?? []) {
		appendUniqueBounded(
			nextSteps,
			clipText(item, SUMMARY_ITEM_MAX_CHARS),
			SUMMARY_LIMITS.nextSteps,
		);
	}
	for (const item of prev?.references ?? []) {
		appendUniqueBounded(
			references,
			clipText(item, SUMMARY_ITEM_MAX_CHARS),
			SUMMARY_LIMITS.references,
		);
	}

	const toolNamesByCallId = new Map<string, string>();
	const userRequests: string[] = [];

	for (const message of input.messages) {
		input.signal?.throwIfAborted();
		if (message.role === "user") {
			const trimmed = message.content.trim();
			if (trimmed) {
				userRequests.push(trimmed);
			}
			continue;
		}
		if (message.role === "assistant") {
			for (const call of message.toolCalls ?? []) {
				toolNamesByCallId.set(call.id, call.function.name);
			}
			if (!message.toolCalls?.length && message.content.trim()) {
				appendUniqueBounded(
					decisions,
					clipText(message.content, SUMMARY_ITEM_MAX_CHARS),
					SUMMARY_LIMITS.decisions,
				);
			}
			continue;
		}
		if (message.role === "tool") {
			const toolName =
				(message.toolCallId
					? toolNamesByCallId.get(message.toolCallId)
					: undefined) ?? "tool";
			try {
				const parsed: unknown = JSON.parse(message.content);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					const record = parsed as Record<string, unknown>;
					if (typeof record.success === "boolean") {
						const detail =
							typeof record.message === "string" && record.message.trim()
								? record.message
								: record.success
									? "completed"
									: "failed";
						const entry = clipText(
							`${toolName}: ${detail}`,
							SUMMARY_ITEM_MAX_CHARS,
						);
						if (record.success) {
							appendUniqueBounded(
								completedWork,
								entry,
								SUMMARY_LIMITS.completedWork,
							);
						} else {
							appendUniqueBounded(
								failedTools,
								entry,
								SUMMARY_LIMITS.failedTools,
							);
						}
					}
					if (
						typeof record.artifactId === "string" &&
						record.artifactId.trim()
					) {
						appendUniqueBounded(
							references,
							clipText(
								`${toolName} artifact=${record.artifactId.trim()}`,
								SUMMARY_ITEM_MAX_CHARS,
							),
							SUMMARY_LIMITS.references,
						);
					}
				}
			} catch {
				// Non-JSON historical tool output is ignored rather than guessed.
			}
		}
	}

	const prevGoal = prev?.goal?.trim();
	const goal = prevGoal
		? clipText(prevGoal, SUMMARY_GOAL_MAX_CHARS)
		: userRequests[0]
			? clipText(userRequests[0], SUMMARY_GOAL_MAX_CHARS)
			: "Continue video editing session";

	const followUpUserRequests = prevGoal ? userRequests : userRequests.slice(1);
	if (followUpUserRequests.length > 0) {
		// Any prior latest user request in nextSteps is superseded once newer user
		// turns are compacted; promote it into constraints so repeated compactions
		// preserve intervening user restrictions and corrections.
		for (let i = 0; i < nextSteps.length; ) {
			const step = nextSteps[i];
			if (step?.startsWith(USER_REQUEST_PREFIX)) {
				const priorRequest = step.slice(USER_REQUEST_PREFIX.length).trim();
				nextSteps.splice(i, 1);
				if (priorRequest && priorRequest !== goal) {
					appendUniqueBounded(
						constraints,
						clipText(priorRequest, SUMMARY_ITEM_MAX_CHARS),
						SUMMARY_LIMITS.constraints,
					);
				}
				continue;
			}
			i++;
		}

		for (const request of followUpUserRequests.slice(0, -1)) {
			if (clipText(request, SUMMARY_GOAL_MAX_CHARS) === goal) continue;
			appendUniqueBounded(
				constraints,
				clipText(request, SUMMARY_ITEM_MAX_CHARS),
				SUMMARY_LIMITS.constraints,
			);
		}

		const latestUserRequest =
			followUpUserRequests[followUpUserRequests.length - 1];
		if (
			latestUserRequest &&
			clipText(latestUserRequest, SUMMARY_GOAL_MAX_CHARS) !== goal
		) {
			appendUniqueBounded(
				nextSteps,
				clipText(
					`${USER_REQUEST_PREFIX}${latestUserRequest}`,
					SUMMARY_ITEM_MAX_CHARS,
				),
				SUMMARY_LIMITS.nextSteps,
			);
		}
	}

	return {
		goal,
		constraints,
		completedWork,
		decisions,
		failedTools,
		openQuestions,
		nextSteps,
		references,
	};
}

/**
 * Narrow registered tool definitions on rimeagent attempt >= 3 when context
 * still overflows after compaction and output-reserve reduction. Returns only
 * registered tool names from `tools`, honoring active role, failed tools, and
 * query-matched built-in or plugin tools within a strict token ceiling.
 */
export function filterAgentToolsForBudget(
	tools: readonly ToolDefinition[],
	context: {
		activeRoleId: string;
		failures: readonly { readonly toolName: string }[];
		userMessage?: string;
		skills?: readonly AgentSkill[];
		maxTokens?: number;
	},
): string[] {
	const byName = new Map<string, { def: ToolDefinition; chars: number }>();
	for (const def of tools) {
		byName.set(def.function.name, {
			def,
			chars: JSON.stringify(def).length + 1,
		});
	}
	const maxChars =
		(context.maxTokens ?? DEFAULT_FILTERED_TOOLS_MAX_TOKENS) * CHARS_PER_TOKEN;

	const selected: string[] = [];
	const selectedSet = new Set<string>();
	let usedChars = 0;

	const tryAdd = (name: string, force = false): boolean => {
		if (selectedSet.has(name)) return true;
		const entry = byName.get(name);
		if (!entry) return false;
		if (!force && usedChars + entry.chars > maxChars) return false;
		selectedSet.add(name);
		selected.push(name);
		usedChars += entry.chars;
		return true;
	};

	// Tier 1: Core inspection, edit, undo/redo, and role delegation.
	for (const name of ESSENTIAL_CORE_TOOLS) {
		tryAdd(name, selected.length === 0);
	}

	// Tier 2: Failed tools and sibling tools from the same registered skill.
	const skills = context.skills ?? [];
	for (const failure of context.failures) {
		tryAdd(failure.toolName);
		for (const skill of skills) {
			const skillTools = [
				...(skill.toolRefs ?? []),
				...(skill.tools?.map((tool) => tool.name) ?? []),
			];
			if (skillTools.includes(failure.toolName)) {
				for (const sibling of skillTools) {
					tryAdd(sibling);
				}
			}
		}
	}

	// Tier 3: Query-matched tools (covers built-in and dynamically registered plugin tools).
	const queryTokens = tokenizeQuery(context.userMessage ?? "");
	if (queryTokens.length > 0) {
		const skillTextByTool = new Map<string, string>();
		for (const skill of skills) {
			const meta =
				`${skill.id} ${skill.name} ${skill.description}`.toLowerCase();
			for (const name of [
				...(skill.toolRefs ?? []),
				...(skill.tools?.map((tool) => tool.name) ?? []),
			]) {
				const prior = skillTextByTool.get(name);
				skillTextByTool.set(name, prior ? `${prior} ${meta}` : meta);
			}
		}

		const queryScored: Array<{ name: string; score: number }> = [];
		for (const def of tools) {
			const name = def.function.name;
			if (selectedSet.has(name)) continue;
			const haystack = [
				name.replace(/_/g, " "),
				def.function.description,
				skillTextByTool.get(name) ?? "",
			]
				.join(" ")
				.toLowerCase();
			let score = 0;
			for (const token of queryTokens) {
				if (haystack.includes(token)) {
					score += name.toLowerCase().includes(token) ? 4 : 2;
				}
			}
			if (score > 0) queryScored.push({ name, score });
		}
		queryScored.sort((a, b) => b.score - a.score);
		for (const { name } of queryScored) {
			tryAdd(name);
		}
	}

	// Tier 4: Active role's preferred tools.
	for (const name of ROLE_PRIORITY_TOOLS[context.activeRoleId] ?? []) {
		tryAdd(name);
	}

	// Tier 5: Remaining core timeline editing tools.
	for (const name of FALLBACK_CORE_TOOLS) {
		tryAdd(name);
	}

	// Preserve any remaining registered tools when the entire set already fits.
	for (const def of tools) {
		tryAdd(def.function.name);
	}

	return selected;
}
