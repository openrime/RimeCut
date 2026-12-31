import { createPanelEditTools } from "./panel-edit-tools";
import { createPanelAssetTools } from "./panel-asset-tools";
import { createPanelProjectTools } from "./panel-project-tools";
import { createTrackingTools } from "./tracking-tools";
import { EditorCore } from "@/core";
import { ToolRegistry } from "rimeagent";
import { createToolContext } from "./tool-context";

import { createGetTimelineTool } from "./timeline/get-timeline";
import { createSeekTool } from "./timeline/seek";

import { createAddTextTool } from "./element/add-text";
import { createAddVideoTool } from "./element/add-video";
import { createAddAudioTool } from "./element/add-audio";
import { createSplitElementTool } from "./element/split-element";
import { createFreezeFrameTool } from "./element/freeze-frame";
import { createDeleteElementsTool } from "./element/delete-elements";
import { createDuplicateElementsTool } from "./element/duplicate-elements";
import { createMoveElementTool } from "./element/move-element";
import { createTrimElementTool } from "./element/trim-element";
import { createUpdateElementTool } from "./element/update-element";
import { createSetElementVolumeTool } from "./element/set-element-volume";
import { createSetSpeedTool } from "./element/set-speed";

import { createUpsertKeyframeTool } from "./keyframe/upsert-keyframe";
import { createRemoveKeyframeTool } from "./keyframe/remove-keyframe";
import { createBatchKeyframesTool } from "./keyframe/batch-keyframes";
import { createListAnimatablePropertiesTool } from "./keyframe/list-animatable-properties";
import { createGetKeyframesTool } from "./keyframe/get-keyframes";
import { createMoveKeyframeTool } from "./keyframe/move-keyframe";
import { createUpdateKeyframeCurveTool } from "./keyframe/update-keyframe-curve";

import { createAddTrackTool } from "./track/add-track";

import { createListEffectsTool } from "./effect/list-effects";
import { createAddEffectTool } from "./effect/add-effect";
import { createAddElementEffectTool } from "./effect/add-element-effect";

import { createListLutsTool } from "./lut/list-luts";
import { createAddLutTool } from "./lut/add-lut";

import { createListTransitionsTool } from "./transition/list-transitions";
import { createAddTransitionTool } from "./transition/add-transition";
import { createRemoveTransitionTool } from "./transition/remove-transition";
import { createSetTransitionDurationTool } from "./transition/set-transition-duration";

import { createListMediaTool } from "./media/list-media";
import { createGetMediaGnssTool } from "./media/get-media-gnss";
import { createWebSearchTool } from "./web/web-search";

import { createUndoTool } from "./history/undo";
import { createRedoTool } from "./history/redo";

import { createSearchTemplatesTool } from "./template/search-templates";
import { createApplyTemplateTool } from "./template/apply-template";
import { createModifyTemplateParamsTool } from "./template/modify-template-params";
import { createAddGraphicTool } from "./graphic/add-graphic";
import { createAddMaskTool } from "./graphic/add-mask";
import { createSaveAsTemplateTool } from "./template/save-as-template";
import { createListReplaceableMediaTool } from "./template/list-replaceable-media";
import { createReplaceTemplateMediaTool } from "./template/replace-template-media";

import { createSearchSoundEffectsTool } from "./audio/search-sound-effects";
import { createAddSoundToTimelineTool } from "./audio/add-sound-to-timeline";

import { createGenaiGenerateVideoTool } from "./genai/genai-generate-video";
import { createGenaiGenerateImageTool } from "./genai/genai-generate-image";
import { createGenaiWritePromptTool } from "./genai/genai-write-prompt";
import { createGenaiTaskTools } from "./genai/genai-task-tools";
import { createGenaiReferenceTools } from "./genai/genai-reference-tools";

export function registerAllTools(): void {
	ToolRegistry.clear();
	const ctx = createToolContext(() => EditorCore.getInstance());

	const tools = [
		...createPanelEditTools(ctx),
		...createPanelAssetTools(ctx),
		...createPanelProjectTools(ctx),
		...createTrackingTools(ctx),
		createGetTimelineTool(ctx),
		createSeekTool(ctx),
		createAddTextTool(ctx),
		createAddVideoTool(ctx),
		createAddAudioTool(ctx),
		createSplitElementTool(ctx),
		createFreezeFrameTool(ctx),
		createDeleteElementsTool(ctx),
		createDuplicateElementsTool(ctx),
		createMoveElementTool(ctx),
		createTrimElementTool(ctx),
		createUpdateElementTool(ctx),
		createSetElementVolumeTool(ctx),
		createSetSpeedTool(ctx),
		createUpsertKeyframeTool(ctx),
		createRemoveKeyframeTool(ctx),
		createListAnimatablePropertiesTool(ctx),
		createGetKeyframesTool(ctx),
		createMoveKeyframeTool(ctx),
		createUpdateKeyframeCurveTool(ctx),
		createAddTrackTool(ctx),
		createListMediaTool(ctx),
		createGetMediaGnssTool(ctx),
		createWebSearchTool(),
		createListEffectsTool(),
		createAddEffectTool(ctx),
		createListLutsTool(),
		createAddLutTool(ctx),
		createListTransitionsTool(),
		createAddTransitionTool(ctx),
		createRemoveTransitionTool(ctx),
		createSetTransitionDurationTool(ctx),
		createUndoTool(ctx),
		createRedoTool(ctx),
		createSearchTemplatesTool(ctx),
		createApplyTemplateTool(ctx),
		createModifyTemplateParamsTool(ctx),
		createAddGraphicTool(ctx),
		createAddMaskTool(ctx),
		createBatchKeyframesTool(ctx),
		createAddElementEffectTool(ctx),
		createSaveAsTemplateTool(ctx),
		createListReplaceableMediaTool(ctx),
		createReplaceTemplateMediaTool(ctx),
		createSearchSoundEffectsTool(),
		createAddSoundToTimelineTool(ctx),
		createGenaiGenerateVideoTool(ctx),
		createGenaiGenerateImageTool(ctx),
		createGenaiWritePromptTool(),
		...createGenaiTaskTools(ctx),
		...createGenaiReferenceTools(ctx),
	];

	for (const tool of tools) {
		ToolRegistry.register(tool);
	}
}

export { ToolRegistry } from "rimeagent";
