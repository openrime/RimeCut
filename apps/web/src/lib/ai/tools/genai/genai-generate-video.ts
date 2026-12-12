import type { AgentTool } from "rimeagent";
import { APPROVAL_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";
import { runVideoGeneration } from "@/lib/genai/video/run-video-generation";
import type { VideoProviderId } from "@/lib/genai/video/types";
import { useGenaiSettingsStore } from "@/stores/genai-settings-store";

export function createGenaiGenerateVideoTool(ctx: ToolContext): AgentTool {
	return {
		name: "genai_generate_video",
		annotations: APPROVAL_ANNOTATIONS,
		description:
			"Generate a video with the selected Seedance or MiniMax H3 provider from a prompt and optional project media references. Save it as a project MediaAsset and insert it on the timeline. BYOK tokens are configured separately in GenAI settings.",
		parameters: {
			type: "object",
			properties: {
				prompt: { type: "string", description: "Video generation prompt." },
				provider: {
					type: "string",
					enum: ["seedance", "minimax-h3"],
					description:
						"Optional provider override; defaults to the GenAI selection.",
				},
				model: {
					type: "string",
					description: "Optional provider model override.",
				},
				durationSeconds: {
					type: "number",
					description:
						"Duration in seconds. Seedance supports its configured options; MiniMax H3 supports integer 4-15.",
				},
				aspectRatio: { type: "string", description: "Output aspect ratio." },
				resolution: {
					type: "string",
					description: "Optional provider resolution.",
				},
				references: {
					type: "array",
					description: "Optional project media references.",
					items: {
						type: "object",
						properties: {
							mediaId: { type: "string" },
							role: {
								type: "string",
								enum: ["first_frame", "last_frame", "reference"],
							},
						},
						required: ["mediaId"],
					},
				},
				insertToTimeline: { type: "boolean", description: "Defaults true." },
				startTime: {
					type: "number",
					description: "Optional timeline insertion time in seconds.",
				},
			},
			required: ["prompt", "durationSeconds", "aspectRatio"],
		},
		async execute(args) {
			const settings = useGenaiSettingsStore.getState();
			const provider =
				(args.provider as VideoProviderId | undefined) ??
				settings.selectedVideoModel.provider;
			const credentials = settings.getVideoCredentials(provider);
			if (!credentials.apiKey.trim()) {
				return {
					success: false,
					message: `${provider} API token is not set. Configure it in the GenAI settings popover.`,
				};
			}
			const prompt = (args.prompt as string | undefined)?.trim();
			if (!prompt)
				return { success: false, message: "Provide a non-empty prompt." };
			const rawReferences =
				(args.references as
					| Array<{ mediaId: string; role?: string }>
					| undefined) ?? [];
			try {
				const result = await runVideoGeneration({
					editor: ctx.editor(),
					provider,
					model: (args.model as string | undefined) ?? credentials.model,
					prompt,
					durationSeconds: args.durationSeconds as number,
					aspectRatio: args.aspectRatio as string,
					resolution:
						(args.resolution as string | undefined) ??
						(provider === "minimax-h3" ? "2K" : "720p"),
					references: rawReferences.map((reference) => ({
						mediaAssetId: reference.mediaId,
						role:
							reference.role === "last_frame"
								? "last_frame"
								: reference.role === "reference"
									? "reference"
									: "first_frame",
					})),
					insertToTimeline: args.insertToTimeline !== false,
					startTimeSeconds:
						typeof args.startTime === "number" ? args.startTime : undefined,
				});
				return {
					success: true,
					undoable: true,
					message: `Generated ${provider} video ${result.providerTaskId}${result.mediaId ? ` and inserted ${result.mediaId} on the timeline` : ""}.`,
					data: {
						provider: result.provider,
						model: result.model,
						providerTaskId: result.providerTaskId,
						mediaId: result.mediaId,
						startTimeSeconds: result.startTimeSeconds,
					},
				};
			} catch (error) {
				return {
					success: false,
					message:
						error instanceof Error ? error.message : "Video generation failed.",
				};
			}
		},
	};
}
