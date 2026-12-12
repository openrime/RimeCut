import type {
	RetrievalConfig as BaseRetrievalConfig,
	ToolFailure,
} from "rimeagent";
import workflowsData from "./rimecut-workflows.json";
import toolGuidesData from "./rimecut-tool-guides.json";
import errorFixesData from "./rimecut-error-fixes.json";
import skillsData from "./rimecut-skills-index.json";
import domainData from "./rimecut-domain-knowledge.json";
import recoveryData from "./rimecut-recovery-strategies.json";
import fewShotData from "./rimecut-few-shot-examples.json";

interface WorkflowEntry {
	id: string;
	keywords: string[];
	title: string;
	steps: string;
	category?: string;
}

interface ToolSubsystem {
	name: string;
	keywords: string[];
	apis: string[];
}

interface ErrorFixEntry {
	id: string;
	category: string;
	errorPattern: string;
	errorRegex: string;
	severity: string;
	frequency: string;
	keywords: string[];
	cause: string;
	fix: {
		wrong?: string;
		correct?: string;
		explanation?: string;
		checkList?: string[];
	};
	relatedErrors?: string[];
}

interface DomainGuide {
	id: string;
	title: string;
	keywords: string[];
	content: string;
}

interface SkillEntry {
	id: string;
	name: string;
	triggers: string[];
	sections: {
		quickStart: string;
		patterns: { title: string; code: string }[];
		gotchas: string[];
		apiQuickRef: string[];
	};
	relatedSkills: string[];
}

export type { ToolFailure };

export interface RetrievalConfig extends BaseRetrievalConfig {
	/** Known values: "editing" | "debug" | "design" | "general". */
	contextType?: string;
	timelineState?: string;
}

interface RecoveryStrategy {
	id: string;
	toolPattern: string;
	errorPattern: string;
	priority: string;
	recovery: string[];
	maxRetries: number;
}

interface FewShotExample {
	id: string;
	intent: string;
	keywords: string[];
	category: string;
	toolSequence: { tool: string; args: string; note?: string }[];
}

const STOP_WORDS = new Set([
	"帮我",
	"请",
	"一下",
	"能",
	"可以",
	"想",
	"要",
	"的",
	"了",
	"吧",
	"呢",
	"吗",
	"给",
	"把",
	"到",
	"在",
	"我",
	"这个",
	"那个",
	"这",
	"那",
	"什么",
	"怎么",
	"the",
	"a",
	"an",
	"is",
	"are",
	"can",
	"please",
	"i",
	"want",
	"to",
	"my",
	"me",
	"do",
	"this",
	"that",
	"it",
	"for",
	"with",
	"how",
	"what",
	"help",
	"make",
	"just",
	"need",
	"would",
	"could",
	"should",
]);

const SYNONYMS: Record<string, string[]> = {
	转场: ["过渡", "衔接"],
	字幕: ["文字", "标题", "caption", "subtitle"],
	剪切: ["分割", "裁切", "split", "cut"],
	调色: ["色彩校正", "颜色", "color grade", "colour"],
	变速: ["加速", "减速", "慢动作", "快放", "slow motion", "speed"],
	关键帧: ["动画", "animate", "keyframe"],
	画中画: ["PIP", "小窗", "overlay"],
	淡入: ["fade in", "渐入"],
	淡出: ["fade out", "渐出"],
	导出: ["输出", "渲染", "export", "render", "delivery"],
	粗剪: ["rough cut", "assembly", "初剪"],
	精剪: ["fine cut", "精修", "精细剪辑"],
	锁定: ["picture lock", "画面锁定"],
	响度: ["LUFS", "loudness", "音量标准"],
	色彩空间: ["color space", "ACES", "CST", "Rec.709"],
	质控: ["QC", "quality control", "质量检查"],
	J剪: ["J-cut", "音频先入", "audio lead"],
	L剪: ["L-cut", "音频延续", "audio trail"],
	匹配剪辑: ["match cut", "graphic match"],
	旁白: ["配音", "voiceover", "narration", "voice over"],
	编码: ["codec", "H.264", "H.265", "ProRes"],
};

const workflows: WorkflowEntry[] = workflowsData.workflows;
const subsystems: ToolSubsystem[] = toolGuidesData.subsystems;
const errorFixes: ErrorFixEntry[] = (
	errorFixesData as { errors: ErrorFixEntry[] }
).errors;
const domainGuides: DomainGuide[] = (domainData as { guides: DomainGuide[] })
	.guides;
const skills: SkillEntry[] = (skillsData as { skills: SkillEntry[] }).skills;
const recoveryStrategies: RecoveryStrategy[] = (
	recoveryData as { strategies: RecoveryStrategy[] }
).strategies;
const fewShotExamples: FewShotExample[] = (
	fewShotData as { examples: FewShotExample[] }
).examples;

function tokenize(text: string): string[] {
	const raw = text
		.toLowerCase()
		.replace(/[^\w一-鿿぀-ヿㇰ-ㇿｦ-ﾟ]+/g, " ")
		.split(/\s+/)
		.filter((t) => t.length > 0);
	const result: string[] = [];
	const CJK_RE = /[一-鿿぀-ヿ]/;
	for (const t of raw) {
		if (STOP_WORDS.has(t)) continue;
		result.push(t);
		if (CJK_RE.test(t) && t.length > 2) {
			for (let i = 0; i <= t.length - 2; i++) {
				const bigram = t.slice(i, i + 2);
				if (!STOP_WORDS.has(bigram)) result.push(bigram);
			}
		}
	}
	return result;
}

function expandSynonyms(tokens: string[]): string[] {
	const expanded = new Set(tokens);
	for (const token of tokens) {
		for (const [canonical, syns] of Object.entries(SYNONYMS)) {
			if (
				token === canonical.toLowerCase() ||
				syns.some((s) => s.toLowerCase() === token)
			) {
				expanded.add(canonical.toLowerCase());
				for (const s of syns) expanded.add(s.toLowerCase());
			}
		}
	}
	return [...expanded];
}

function scoreMatch(keywords: string[], queryTokens: string[]): number {
	let score = 0;
	for (const token of queryTokens) {
		for (const kw of keywords) {
			if (kw === token) {
				score += 3;
			} else if (kw.includes(token) || token.includes(kw)) {
				score += 1;
			}
		}
	}
	return score;
}

const FREQUENCY_SCORE: Record<string, number> = {
	"very-common": 4,
	common: 3,
	uncommon: 2,
	rare: 1,
};

function truncateToTokenBudget(text: string, maxTokens: number): string {
	const maxChars = maxTokens * 4;
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n... (truncated)`;
}

function retrieveErrorFixes(errors: string[], maxResults = 3): ErrorFixEntry[] {
	const results: ErrorFixEntry[] = [];
	const seen = new Set<string>();

	for (const error of errors) {
		for (const entry of errorFixes) {
			if (seen.has(entry.id)) continue;
			try {
				if (new RegExp(entry.errorRegex, "i").test(error)) {
					results.push(entry);
					seen.add(entry.id);
				}
			} catch {
				// invalid regex, skip
			}
		}
	}

	if (results.length < maxResults) {
		const errorTokens = tokenize(errors.join(" "));
		for (const entry of errorFixes) {
			if (seen.has(entry.id)) continue;
			if (scoreMatch(entry.keywords, errorTokens) > 2) {
				results.push(entry);
				seen.add(entry.id);
			}
		}
	}

	return results
		.sort(
			(a, b) =>
				(FREQUENCY_SCORE[b.frequency] ?? 0) -
				(FREQUENCY_SCORE[a.frequency] ?? 0),
		)
		.slice(0, maxResults);
}

function retrieveSkillContext(
	query: string,
	contextType: string,
	maxSkills = 2,
): string[] {
	if (contextType === "design") return [];
	const tokens = expandSynonyms(tokenize(query));
	if (tokens.length === 0) return [];

	const scored = skills.map((s) => ({
		skill: s,
		score: scoreMatch(s.triggers, tokens),
	}));

	const topSkills = scored
		.filter((s) => s.score > 2)
		.sort((a, b) => b.score - a.score)
		.slice(0, maxSkills);

	const parts: string[] = [];
	for (const { skill } of topSkills) {
		parts.push(`\n### [Skill: ${skill.name}]`);

		if (contextType === "debug") {
			if (skill.sections.gotchas.length > 0) {
				parts.push("**Gotchas:**");
				for (const g of skill.sections.gotchas.slice(0, 5)) {
					parts.push(`- ${g}`);
				}
			}
			if (skill.sections.apiQuickRef.length > 0) {
				parts.push("**API Quick Reference:**");
				for (const a of skill.sections.apiQuickRef.slice(0, 8)) {
					parts.push(`- ${a}`);
				}
			}
		} else {
			if (skill.sections.patterns.length > 0) {
				for (const p of skill.sections.patterns.slice(0, 3)) {
					parts.push(`**${p.title}:**`);
					parts.push("```");
					parts.push(p.code);
					parts.push("```");
				}
			}
			if (skill.sections.gotchas.length > 0) {
				parts.push("**Gotchas:**");
				for (const g of skill.sections.gotchas.slice(0, 3)) {
					parts.push(`- ${g}`);
				}
			}
		}
	}
	return parts;
}

const ERROR_SKILL_MAP: Record<string, string[]> = {
	"transition|fade|dissolve|wipe": ["transitions"],
	"text|font|title|caption|subtitle": ["text-overlay"],
	"split|trim|delete|move|speed|cut": ["clip-editing"],
	"effect|filter|lut|color": ["effects-color", "color-science"],
	"audio|music|volume|sound": ["audio-mixing"],
	"keyframe|animate|motion|opacity": ["keyframe-animation"],
	"timeline|track|seek|playhead": ["timeline-management"],
	"export|render|codec|format|bitrate": ["export-delivery"],
	"workflow|rough|fine|assembly|lock": ["project-workflow"],
	"j.cut|l.cut|match.cut|continuity|pacing": ["editing-theory"],
	"flash.frame|sync|qc|quality": ["quality-control"],
};

function retrieveSkillGotchasForError(error: string): string[] {
	const matchedSkillIds = new Set<string>();
	for (const [pattern, skillIds] of Object.entries(ERROR_SKILL_MAP)) {
		if (new RegExp(pattern, "i").test(error)) {
			for (const id of skillIds) matchedSkillIds.add(id);
		}
	}

	const gotchas: string[] = [];
	for (const skill of skills) {
		if (matchedSkillIds.has(skill.id)) {
			for (const g of skill.sections.gotchas) {
				gotchas.push(`[${skill.name}] ${g}`);
			}
		}
	}
	return gotchas;
}

function retrieveFewShotExamples(query: string, maxResults = 2): string[] {
	const tokens = expandSynonyms(tokenize(query));
	if (tokens.length === 0) return [];

	const scored = fewShotExamples.map((ex) => ({
		ex,
		score: scoreMatch(ex.keywords, tokens),
	}));

	const top = scored
		.filter((s) => s.score > 2)
		.sort((a, b) => b.score - a.score)
		.slice(0, maxResults);

	const parts: string[] = [];
	for (const { ex } of top) {
		parts.push(`\n**Example: ${ex.intent}**`);
		parts.push("```");
		for (const step of ex.toolSequence) {
			const note = step.note ? ` // ${step.note}` : "";
			parts.push(`${step.tool}(${step.args})${note}`);
		}
		parts.push("```");
	}
	return parts;
}

function retrieveWorkflows(
	query: string,
	maxResults = 3,
	categoryFilter?: string,
): WorkflowEntry[] {
	const tokens = expandSynonyms(tokenize(query));
	if (tokens.length === 0) return [];

	const filtered = categoryFilter
		? workflows.filter((w) => w.category === categoryFilter)
		: workflows;

	return filtered
		.map((w) => ({ w, score: scoreMatch(w.keywords, tokens) }))
		.filter((s) => s.score > 0)
		.sort((a, b) => b.score - a.score)
		.slice(0, maxResults)
		.map((s) => s.w);
}

function retrieveDomainGuides(query: string, maxResults = 2): DomainGuide[] {
	const tokens = expandSynonyms(tokenize(query));
	if (tokens.length === 0) return [];

	return domainGuides
		.map((g) => ({ g, score: scoreMatch(g.keywords, tokens) }))
		.filter((s) => s.score > 0)
		.sort((a, b) => b.score - a.score)
		.slice(0, maxResults)
		.map((s) => s.g);
}

function retrieveToolGuides(query: string, maxResults = 3): ToolSubsystem[] {
	const tokens = expandSynonyms(tokenize(query));
	if (tokens.length === 0) return [];

	return subsystems
		.map((s) => ({ s, score: scoreMatch(s.keywords, tokens) }))
		.filter((s) => s.score > 0)
		.sort((a, b) => b.score - a.score)
		.slice(0, maxResults)
		.map((s) => s.s);
}

export function buildRagContext(
	userMessage: string,
	config?: RetrievalConfig,
): string {
	const contextType = config?.contextType ?? "general";
	const parts: string[] = [];
	const seenWorkflowIds = new Set<string>();

	// === Level 0: Structure-aware (new project / template requests) ===
	const NEW_PROJECT_KEYWORDS =
		/新建|创建|从头|制作一个|帮我做|create|new project|make a|build/i;
	if (NEW_PROJECT_KEYWORDS.test(userMessage)) {
		const structureWorkflows = retrieveWorkflows(userMessage, 2, "structure");
		if (structureWorkflows.length > 0) {
			parts.push("### Project Structure Reference");
			for (const w of structureWorkflows) {
				seenWorkflowIds.add(w.id);
				parts.push(`\n**${w.title}:**\n${w.steps}`);
			}
		}
	}

	// === Level 0.1: Category-aware (domain classification) ===
	const CATEGORY_KEYWORDS: Record<string, RegExp> = {
		transition: /转场|过渡|淡入|淡出|dissolve|fade|transition|wipe/i,
		composition: /画中画|叠加|分屏|PIP|overlay|split.?screen|picture.?in/i,
		color:
			/调色|滤镜|LUT|color.?grad|filter|色彩|CST|ACES|色彩空间|scopes|waveform|vectorscope/i,
		audio:
			/音频|音乐|配音|BGM|混音|audio|music|voice|sound|LUFS|loudness|响度|旁白|voiceover/i,
		text: /文字|字幕|标题|caption|title|subtitle|lower.?third/i,
		animation: /关键帧|动画|缓动|keyframe|animate|motion|ken.?burns/i,
		editing:
			/J.?cut|L.?cut|match.?cut|jump.?cut|J剪|L剪|匹配|粗剪|精剪|rough.?cut|fine.?cut|pacing|节奏|montage|蒙太奇|continuity|连续性/i,
		export:
			/导出|输出|渲染|编码|格式|export|render|codec|delivery|bitrate|H\.264|H\.265|ProRes|YouTube|TikTok|Instagram/i,
	};
	for (const [category, regex] of Object.entries(CATEGORY_KEYWORDS)) {
		if (regex.test(userMessage)) {
			const categoryWorkflows = retrieveWorkflows(userMessage, 2, category);
			if (categoryWorkflows.length > 0) {
				parts.push(`\n### ${category} Reference`);
				for (const w of categoryWorkflows) {
					seenWorkflowIds.add(w.id);
					parts.push(`\n**${w.title}:**\n${w.steps}`);
				}
			}
		}
	}

	// === Level 0.2: Skill domain retrieval ===
	const skillParts = retrieveSkillContext(userMessage, contextType);
	if (skillParts.length > 0) {
		parts.push(...skillParts);
	}

	// === Level 0.5: Timeline snapshot (current project structure) ===
	if (config?.timelineState) {
		parts.push("\n### Current Timeline Structure");
		parts.push(config.timelineState.slice(0, 1200));
	}

	// === Level 1: Error-driven retrieval ===
	if (
		config?.failedTools?.length &&
		(contextType === "debug" || contextType === "general")
	) {
		const fixes = retrieveErrorFixes(config.failedTools, 3);
		if (fixes.length > 0) {
			parts.push("### Error Diagnosis Reference");
			for (const fix of fixes) {
				parts.push(`\n**[${fix.category}] ${fix.errorPattern}**`);
				parts.push(`Cause: ${fix.cause}`);
				if (fix.fix.wrong && fix.fix.correct) {
					parts.push(`Wrong: \`${fix.fix.wrong.split("\n")[0]}\``);
					parts.push(`Correct: \`${fix.fix.correct.split("\n")[0]}\``);
				}
				if (fix.fix.explanation) {
					parts.push(`Fix: ${fix.fix.explanation}`);
				}
				if (fix.fix.checkList?.length) {
					for (const item of fix.fix.checkList) {
						parts.push(`  - ${item}`);
					}
				}
			}
		}

		const errorStr = config.failedTools.join(" ");
		const skillGotchas = retrieveSkillGotchasForError(errorStr);
		if (skillGotchas.length > 0) {
			parts.push("\n### Skill Gotchas");
			for (const g of skillGotchas.slice(0, 5)) {
				parts.push(`- ${g}`);
			}
		}
	}

	// === Level 2.5: Few-shot examples ===
	const fewShotParts = retrieveFewShotExamples(userMessage, 2);
	if (fewShotParts.length > 0) {
		parts.push("\n### Successful Tool Sequences (Examples)");
		parts.push(...fewShotParts);
	}

	// === Level 3: Intent matching (workflows + domain guides) — deduplicated ===
	const matchedWorkflows = retrieveWorkflows(userMessage, 3).filter(
		(w) => !seenWorkflowIds.has(w.id),
	);
	const matchedGuides = retrieveDomainGuides(userMessage, 2);

	if (matchedWorkflows.length > 0) {
		parts.push("\n### Reference Workflows");
		for (const w of matchedWorkflows) {
			parts.push(`\n**${w.title}:**\n${w.steps}`);
		}
	}

	if (matchedGuides.length > 0) {
		parts.push("\n### Domain Reference");
		for (const g of matchedGuides) {
			const content =
				g.content.length > 600 ? `${g.content.slice(0, 600)}...` : g.content;
			parts.push(`\n**${g.title}:**\n${content}`);
		}
	}

	// === Level 4: Tool quick reference ===
	if (contextType !== "debug") {
		const matchedTools = retrieveToolGuides(userMessage, 3);
		if (matchedTools.length > 0) {
			parts.push("\n### Related Tools");
			for (const t of matchedTools) {
				parts.push(`\n**${t.name}:**`);
				for (const a of t.apis.slice(0, 8)) {
					parts.push(`- ${a}`);
				}
			}
		}
	}

	if (parts.length === 0) return "";

	const fullContext = `=== Related References ===\n${parts.join("\n")}`;

	return truncateToTokenBudget(fullContext, 4000);
}

const PRIORITY_ORDER: Record<string, number> = { high: 3, medium: 2, low: 1 };

function findRecoveryStrategy(
	toolName: string,
	errorMessage: string,
): RecoveryStrategy | null {
	let best: RecoveryStrategy | null = null;
	let bestPriority = -1;

	for (const s of recoveryStrategies) {
		try {
			const toolMatch = new RegExp(s.toolPattern, "i").test(toolName);
			const errorMatch = new RegExp(s.errorPattern, "i").test(errorMessage);
			if (toolMatch && errorMatch) {
				const p = PRIORITY_ORDER[s.priority] ?? 0;
				if (p > bestPriority) {
					best = s;
					bestPriority = p;
				}
			}
		} catch {
			// invalid regex
		}
	}
	return best;
}

export function buildErrorRecoveryContext(failures: ToolFailure[]): string {
	if (failures.length === 0) return "";

	const parts: string[] = [
		"=== RECOVERY INSTRUCTIONS (tool failures detected) ===",
		"The following tools JUST FAILED. Follow the recovery steps EXACTLY before retrying.\n",
	];

	for (const f of failures) {
		const strategy = findRecoveryStrategy(f.toolName, f.errorMessage);
		parts.push(`**${f.toolName} failed:** ${f.errorMessage}`);

		if (strategy) {
			parts.push(`Recovery (${strategy.priority} priority):`);
			for (const step of strategy.recovery) {
				parts.push(`  → ${step}`);
			}
			if (strategy.maxRetries <= 1) {
				parts.push("  → If this fails again, explain the issue to the user.");
			}
		} else {
			parts.push("Recovery:");
			parts.push("  → Call get_timeline() to refresh state before retrying");
			parts.push("  → If this fails again, explain the issue to the user.");
		}
		parts.push("");
	}

	return truncateToTokenBudget(parts.join("\n"), 1500);
}

export const _testHelpers = {
	tokenize,
	expandSynonyms,
	scoreMatch,
	retrieveWorkflows,
	retrieveErrorFixes,
	retrieveSkillContext,
	retrieveDomainGuides,
	retrieveToolGuides,
	retrieveFewShotExamples,
};
