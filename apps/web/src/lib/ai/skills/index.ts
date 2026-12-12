import { SkillRegistry } from "rimeagent";
import type { AgentSkill } from "rimeagent";
import type { PluginAgentSkill, PluginToolHost } from "@rimecut/api";
import { injectionDispatcher } from "@/lib/plugins/dispatcher";
import { EditorCore } from "@/core";
import { createToolContext } from "@/lib/ai/tools/tool-context";
import type { HostAgentTool } from "@/lib/ai/tools/annotations";
import { resolveElement } from "@/lib/ai/context/id-resolver";
import { applyMovementPreset } from "@/lib/movement";
import { transitionsSkill } from "./transitions";
import { textOverlaySkill } from "./text-overlay";
import { clipEditingSkill } from "./clip-editing";
import { effectsColorSkill } from "./effects-color";
import { audioMixingSkill } from "./audio-mixing";
import { keyframeAnimationSkill } from "./keyframe-animation";
import { timelineManagementSkill } from "./timeline-management";
import { projectWorkflowSkill } from "./project-workflow";
import { exportDeliverySkill } from "./export-delivery";
import { editingTheorySkill } from "./editing-theory";
import { colorScienceSkill } from "./color-science";
import { qualityControlSkill } from "./quality-control";
import { packagingDesignSkill } from "./packaging-design";
import { genaiPipelineSkill } from "./genai-pipeline";

export function registerAllSkills(): void {
	SkillRegistry.clear();
	const all = [
		transitionsSkill,
		textOverlaySkill,
		clipEditingSkill,
		effectsColorSkill,
		audioMixingSkill,
		keyframeAnimationSkill,
		timelineManagementSkill,
		projectWorkflowSkill,
		exportDeliverySkill,
		editingTheorySkill,
		colorScienceSkill,
		qualityControlSkill,
		packagingDesignSkill,
		genaiPipelineSkill,
	];
	for (const skill of all) {
		SkillRegistry.register(skill);
	}
}

/**
 * Load skills from all registered plugins that expose the agentSkills facet.
 * Called after registerAllSkills() — appends to SkillRegistry without clearing.
 */
export function registerPluginSkills(): void {
	for (const skill of injectionDispatcher
		.dispatch("ai.skills", undefined)
		.flatMap((skills) => [...skills])) {
		SkillRegistry.register(adaptPluginSkill(skill));
	}
}

export function adaptPluginSkill(ps: PluginAgentSkill): AgentSkill {
	const tools: HostAgentTool[] = (ps.toolFactories ?? []).map((factory) => ({
		name: factory.name,
		description: factory.description,
		parameters: factory.parameters,
		annotations: factory.annotations,
		hostUndoable: factory.hostUndoable,
		execute: (args: Record<string, unknown>) =>
			factory.execute(args, createPluginToolHost()),
	}));

	return {
		id: ps.id,
		name: ps.name,
		description: ps.description,
		toolRefs: ps.toolRefs ? [...ps.toolRefs] : undefined,
		tools: tools.length > 0 ? tools : undefined,
		promptLayers: ps.promptLayers
			? ps.promptLayers.map((l) => ({
					id: l.id,
					content: l.content,
					priority: l.priority,
				}))
			: undefined,
	};
}

function createPluginToolHost(): PluginToolHost {
	const editor = createToolContext(() => EditorCore.getInstance()).editor();
	return {
		getOutputAspect() {
			const { width, height } = editor.project.getActive().settings.canvasSize;
			return width / height;
		},
		updateElements(updates) {
			return editor.timeline.updateElements(updates);
		},
		resolveElement(query: string) {
			return resolveElement(query);
		},
		applyMovementPreset(input) {
			return applyMovementPreset(input, editor);
		},
		getMediaAsset(elementId: string) {
			const resolved = this.resolveElement(elementId);
			if (!resolved) return null;
			const el = resolved.element as Record<string, unknown>;
			const mediaAssetId = el.mediaAssetId as string | undefined;
			if (!mediaAssetId) return null;
			const assets = editor.media?.getAssets?.() ?? [];
			return (
				(assets as Array<Record<string, unknown>>).find(
					(a) => a.id === mediaAssetId,
				) ?? null
			);
		},
		getIsPlaying() {
			return editor.playback.getIsPlaying();
		},
		pausePlayback() {
			if (!editor.playback.getIsPlaying()) return false;
			editor.playback.pause();
			return true;
		},
	};
}

export { SkillRegistry } from "rimeagent";
