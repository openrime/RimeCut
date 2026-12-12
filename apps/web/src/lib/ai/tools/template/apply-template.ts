import type { AgentTool } from "rimeagent";
import { EDIT_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";

export function createApplyTemplateTool(ctx: ToolContext): AgentTool {
	return {
		name: "apply_template",
		annotations: EDIT_ANNOTATIONS,
		description:
			"Apply a template to the current project. Use search_templates first to find a template ID. Supports inserting as a new scene, inserting clip elements into a track, or replacing the current scene.",
		parameters: {
			type: "object",
			properties: {
				templateId: {
					type: "string",
					description: "Template ID from search_templates results",
				},
				params: {
					type: "object",
					description:
						"Template parameter overrides as key-value pairs (e.g. {mainTitle: 'My Video', primaryColor: '#FF0000'}). Use search_templates to discover available params.",
				},
				insertMode: {
					type: "string",
					enum: ["new-scene", "insert-clip", "replace-scene"],
					description:
						"How to apply the template: 'new-scene' adds a new scene (default), 'insert-clip' inserts elements into an existing track, 'replace-scene' replaces the current scene content",
				},
				trackId: {
					type: "string",
					description:
						"Target track ID for insert-clip mode. Required when insertMode is 'insert-clip'.",
				},
				insertTime: {
					type: "number",
					description:
						"Insert position in seconds for insert-clip mode (default 0)",
				},
			},
			required: ["templateId"],
		},
		async execute(args) {
			const templateId = args.templateId as string;
			const params = (args.params as Record<string, unknown>) ?? {};
			const insertMode = (args.insertMode as string) ?? "new-scene";

			const editor = ctx.editor();
			const template = editor.templates.getTemplate(templateId);
			if (!template) {
				return {
					success: false,
					message: `Template "${templateId}" not found. Use search_templates to find available templates.`,
				};
			}

			const project = editor.project.getActive();
			if (!project) {
				return { success: false, message: "No active project." };
			}

			const paramValues: Record<string, string | number | boolean> = {};
			for (const [k, v] of Object.entries(params)) {
				if (
					typeof v === "string" ||
					typeof v === "number" ||
					typeof v === "boolean"
				) {
					paramValues[k] = v;
				}
			}

			if (insertMode === "new-scene") {
				const scene = editor.templates.insertTemplateScene(
					templateId,
					paramValues,
				);
				if (!scene) {
					return {
						success: false,
						message: "Failed to instantiate template scene.",
					};
				}

				try {
					await editor.scenes.insertScene({ scene });
				} catch (error) {
					return {
						success: false,
						message: `Failed to insert template scene: ${error instanceof Error ? error.message : String(error)}`,
					};
				}

				return {
					success: true,
					message: `Applied template "${template.name}" as new scene "${scene.name}".`,
					undoable: true,
					data: { sceneId: scene.id, templateId },
				};
			}

			if (insertMode === "insert-clip") {
				const trackId = args.trackId as string | undefined;
				if (!trackId) {
					return {
						success: false,
						message: "trackId is required for insert-clip mode.",
					};
				}
				const insertTimeSec = (args.insertTime as number) ?? 0;
				const insertTimeTicks = ctx.convert.toTicks(insertTimeSec);

				const clip = editor.templates.insertTemplateClip(
					templateId,
					trackId,
					insertTimeTicks,
					paramValues,
				);
				if (!clip) {
					return {
						success: false,
						message:
							"Failed to insert template clip. Template may not have clip-level elements.",
					};
				}

				const scene = editor.scenes.getActiveSceneOrNull();
				const track = scene
					? [...scene.tracks.overlay, ...scene.tracks.audio].find(
							(candidate) => candidate.id === trackId,
						)
					: null;
				if (!track)
					return {
						success: false,
						message: `Track "${trackId}" is not available in the active Session.`,
					};
				let insertedElementId: string;
				try {
					insertedElementId = await editor.timeline.insertElement({
						element: clip,
						placement: { mode: "explicit", trackId },
					});
				} catch (error) {
					return {
						success: false,
						message: `Failed to insert template clip through the active Session: ${error instanceof Error ? error.message : String(error)}`,
					};
				}

				return {
					success: true,
					message: `Inserted template clip from template "${template.name}" into track at ${insertTimeSec}s.`,
					undoable: true,
					data: {
						elementIds: [insertedElementId],
						templateId,
					},
				};
			}

			if (insertMode === "replace-scene") {
				const currentScene = editor.scenes.getActiveSceneOrNull();
				if (!currentScene) {
					return {
						success: false,
						message: "No active scene to replace.",
					};
				}
				if (currentScene.isMain) {
					return {
						success: false,
						message:
							"Cannot replace the main scene. Use insertMode 'new-scene' instead.",
					};
				}

				const scene = editor.templates.insertTemplateScene(
					templateId,
					paramValues,
				);
				if (!scene) {
					return {
						success: false,
						message: "Failed to instantiate template scene.",
					};
				}

				try {
					await editor.scenes.replaceScene({
						scene,
						replacedSceneId: currentScene.id,
					});
				} catch (error) {
					return {
						success: false,
						message: `Failed to replace scene: ${error instanceof Error ? error.message : String(error)}`,
					};
				}

				return {
					success: true,
					message: `Replaced current scene with template "${template.name}".`,
					undoable: true,
					data: { sceneId: scene.id, templateId },
				};
			}

			return {
				success: false,
				message: `Unknown insertMode "${insertMode}". Use 'new-scene', 'insert-clip', or 'replace-scene'.`,
			};
		},
	};
}
