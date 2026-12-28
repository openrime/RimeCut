import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";
import type { TemplateParamValue } from "@/lib/templates/types";

export function createModifyTemplateParamsTool(ctx: ToolContext): AgentTool {
	return {
		name: "modify_template_params",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Modify parameters of a template that was previously applied to a scene. Changes text, colors, duration, and other editable properties. Only works on scenes created from templates.",
		parameters: {
			type: "object",
			properties: {
				sceneId: {
					type: "string",
					description:
						"Scene ID to modify. If omitted, uses the current active scene.",
				},
				paramUpdates: {
					type: "object",
					description:
						"Parameter key-value pairs to update (e.g. {mainTitle: 'New Title', primaryColor: '#00FF00'})",
				},
			},
			required: ["paramUpdates"],
		},
		async execute(args) {
			const paramUpdates = args.paramUpdates as Record<string, unknown>;
			const sceneId = args.sceneId as string | undefined;

			const editor = ctx.editor();
			const project = editor.project.getActive();
			if (!project) {
				return { success: false, message: "No active project." };
			}
			// Reading the Session-backed scene projection is safe; mutation below
			// is intentionally rejected until a typed atomic template-params command exists.
			const scene = sceneId
				? editor.scenes.getScenes().find((s) => s.id === sceneId)
				: editor.scenes.getActiveSceneOrNull();

			if (!scene) {
				return {
					success: false,
					message: sceneId
						? `Scene "${sceneId}" not found.`
						: "No active scene.",
				};
			}

			const meta = scene.templateMeta;
			if (!meta) {
				return {
					success: false,
					message:
						"This scene was not created from a template. Use apply_template first.",
				};
			}

			const template = editor.templates.getTemplate(meta.templateId);
			if (!template) {
				return {
					success: false,
					message: `Original template "${meta.templateId}" no longer available.`,
				};
			}

			const mergedParams: Record<string, TemplateParamValue> = {
				...meta.appliedParams,
			};
			const updatedKeys: string[] = [];

			for (const [key, value] of Object.entries(paramUpdates)) {
				const paramDef = template.params.find((p) => p.key === key);
				if (!paramDef) continue;

				if (
					typeof value === "string" ||
					typeof value === "number" ||
					typeof value === "boolean"
				) {
					mergedParams[key] = value;
					updatedKeys.push(key);
				}
			}

			if (updatedKeys.length === 0) {
				const availableKeys = template.params.map(
					(p) => `${p.key} (${p.type})`,
				);
				return {
					success: false,
					message: `No valid parameters matched. Available params: ${availableKeys.join(", ")}`,
				};
			}

			if (typeof editor.templates.reapplyParameters !== "function")
				return {
					success: false,
					message:
						"Template parameter reapplication requires the active Session template command.",
				};
			await editor.templates.reapplyParameters(
				scene.id,
				Object.fromEntries(updatedKeys.map((key) => [key, mergedParams[key]])),
			);
			return {
				success: true,
				message: `Updated template parameters: ${updatedKeys.join(", ")}`,
				undoable: true,
			};
		},
	};
}
