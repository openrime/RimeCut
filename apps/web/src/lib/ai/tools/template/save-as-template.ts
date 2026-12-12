import type { AgentTool } from "rimeagent";
import { APPROVAL_ANNOTATIONS } from "../annotations";
import type {
	TemplateCategory,
	TemplateParamDefinition,
	ParamBinding,
} from "@/lib/templates/types";
import type { ToolContext } from "../tool-context";

const VALID_CATEGORIES: TemplateCategory[] = [
	"intro",
	"outro",
	"lower-third",
	"title-card",
	"end-card",
	"bumper",
	"countdown",
	"social-story",
	"social-post",
	"social-cover",
	"social-ad",
	"text-animation",
	"logo-reveal",
	"photo-slideshow",
	"split-screen",
	"picture-in-picture",
	"quote",
	"data-visualization",
	"chart-animation",
	"infographic",
	"list-reveal",
	"comparison",
	"background",
	"overlay",
	"frame",
	"watermark",
];

interface EditableParamInput {
	label: string;
	type?: string;
	elementId: string;
	paramPath: string;
	default?: string | number | boolean;
}

export function createSaveAsTemplateTool(ctx: ToolContext): AgentTool {
	return {
		name: "save_as_template",
		annotations: APPROVAL_ANNOTATIONS,
		description:
			"Save the current scene as a reusable template. Optionally define editable parameters that users can customize when applying the template.",
		parameters: {
			type: "object",
			properties: {
				name: {
					type: "string",
					description: "Template name",
				},
				category: {
					type: "string",
					enum: [...VALID_CATEGORIES],
					description: "Template category",
				},
				tags: {
					type: "array",
					items: { type: "string" },
					description: "Tags for search/discovery",
				},
				description: {
					type: "string",
					description: "Template description",
				},
				editableParams: {
					type: "array",
					items: {
						type: "object",
						properties: {
							label: {
								type: "string",
								description: "User-facing label",
							},
							type: {
								type: "string",
								enum: [
									"text",
									"number",
									"color",
									"boolean",
									"select",
									"font",
									"duration",
								],
								description: "Parameter type (default: auto-detect)",
							},
							elementId: {
								type: "string",
								description: "Element ID whose property this param controls",
							},
							paramPath: {
								type: "string",
								description:
									"Property path within the element (e.g. 'params.fill', 'name')",
							},
							default: {
								description: "Default value",
							},
						},
						required: ["label", "elementId", "paramPath"],
					},
					description:
						"Array of editable parameters to expose when applying the template",
				},
			},
			required: ["name", "category"],
		},
		async execute(args) {
			const editor = ctx.editor();
			const scene = editor.scenes.getActiveSceneOrNull();
			if (!scene) {
				return { success: false, message: "No active scene." };
			}

			const name = args.name as string;
			const category = args.category as TemplateCategory;
			const tags = (args.tags as string[]) ?? [];
			const description = (args.description as string) ?? "";

			const editableInputs =
				(args.editableParams as EditableParamInput[]) ?? [];
			const paramDefs: TemplateParamDefinition[] = [];

			for (const input of editableInputs) {
				const key = input.label
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "_")
					.replace(/^_|_$/g, "");

				const paramType = (input.type ??
					"text") as TemplateParamDefinition["type"];
				const defaultValue = input.default ?? (paramType === "number" ? 0 : "");

				const binding: ParamBinding = {
					target: {
						type: "element-prop",
						elementId: input.elementId,
						path: input.paramPath,
					},
				};

				paramDefs.push({
					key,
					label: input.label,
					type: paramType,
					default: defaultValue,
					bindings: [binding],
				});
			}

			const sceneDurationTicks = Math.max(...getAllElementEndTimes(scene), 0);
			const sceneDurationSec = ctx.convert.toSeconds(sceneDurationTicks);

			const template = await editor.templates.saveAsTemplate(scene, {
				name,
				category,
				tags,
				description,
				duration: sceneDurationSec,
				params: paramDefs,
			});

			return {
				success: true,
				message: `Saved template "${name}" (id: ${template.id}, category: ${category}, ${paramDefs.length} editable param(s))`,
				data: {
					templateId: template.id,
					name: template.name,
					category: template.category,
					paramCount: paramDefs.length,
				},
			};
		},
	};
}

function getAllElementEndTimes(
	scene: import("@/lib/timeline/types").TScene,
): number[] {
	const ends: number[] = [];
	const allTracks = [
		scene.tracks.main,
		...scene.tracks.overlay,
		...scene.tracks.audio,
	];
	for (const track of allTracks) {
		for (const el of track.elements) {
			ends.push((el.startTime as number) + (el.duration as number));
		}
	}
	return ends;
}
