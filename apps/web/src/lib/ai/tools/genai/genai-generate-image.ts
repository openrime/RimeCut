import type { AgentTool } from "rimeagent";
import { APPROVAL_ANNOTATIONS } from "../annotations";
import type { ToolContext } from "../tool-context";
import {
	generateOpenAIImages,
	OpenAIImageApiKeyMissingError,
	pickOpenAIImageSize,
} from "@/lib/genai/openai-image-client";
import { materializeGenaiImage } from "@/lib/genai/insert-image";
import { useGenaiSettingsStore } from "@/stores/genai-settings-store";
import { useGenaiTasksStore } from "@/stores/genai-tasks-store";

function makeId(): string {
	return typeof crypto !== "undefined" && "randomUUID" in crypto
		? crypto.randomUUID()
		: `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * `genai_generate_image` — generate one or more images with OpenAI's
 * `gpt-image-1` and save them as project MediaAssets so they show up in
 * the Media tab and can be used as `genai_generate_video` reference frames.
 *
 * Does NOT insert the image on the timeline — image-only stills the user
 * can drag manually if they want. For the "make me a video" story the
 * agent should chain this into `genai_generate_video`.
 */
export function createGenaiGenerateImageTool(ctx: ToolContext): AgentTool {
	return {
		name: "genai_generate_image",
		annotations: APPROVAL_ANNOTATIONS,
		description:
			"Generate 1-4 reference images with OpenAI gpt-image-1 and save them " +
			"as project MediaAssets (visible in the Media tab). Returns the " +
			"resulting mediaIds so a follow-up `genai_generate_video` call " +
			"can reference them. BYOK — OpenAI API key must be set in the GenAI " +
			"tab settings.",
		parameters: {
			type: "object",
			properties: {
				prompt: {
					type: "string",
					description: "Image-generation prompt.",
				},
				aspectRatio: {
					type: "string",
					description: "'16:9', '9:16', '1:1', or '2.35:1'.",
				},
				n: {
					type: "number",
					description: "Number of variants to generate (1-4, default 1).",
				},
			},
			required: ["prompt", "aspectRatio"],
		},
		async execute(args) {
			const settings = useGenaiSettingsStore.getState();
			if (!settings.openaiImage.apiKey.trim()) {
				return {
					success: false,
					message:
						"OpenAI API key is not set. Configure it in the GenAI settings popover.",
				};
			}

			const prompt = (args.prompt as string | undefined)?.trim();
			if (!prompt)
				return { success: false, message: "Provide a non-empty prompt." };

			const aspectRatio = args.aspectRatio as string;
			if (!aspectRatio)
				return { success: false, message: "Missing aspectRatio." };

			const rawN = args.n;
			const n =
				typeof rawN === "number" && Number.isFinite(rawN)
					? Math.max(1, Math.min(4, Math.floor(rawN)))
					: 1;

			const editor = ctx.editor();
			const tasksStore = useGenaiTasksStore.getState();
			const clientTaskId = makeId();
			const now = Date.now();
			tasksStore.add({
				id: clientTaskId,
				kind: "image",
				status: "running",
				prompt,
				model: settings.openaiImage.model,
				aspectRatio,
				createdAt: now,
				updatedAt: now,
				progressPercent: 40,
			});

			try {
				const results = await generateOpenAIImages({
					apiKey: settings.openaiImage.apiKey,
					baseUrl: settings.openaiImage.baseUrl,
					model: settings.openaiImage.model,
					prompt,
					n,
					size: pickOpenAIImageSize(aspectRatio),
				});

				const mediaIds: string[] = [];
				for (let i = 0; i < results.length; i++) {
					const r = results[i];
					const materialized = await materializeGenaiImage({
						editor,
						batchId: clientTaskId,
						variantIndex: i,
						b64: r.b64,
						mimeType: r.mimeType,
						prompt,
						model: settings.openaiImage.model,
						aspectRatio,
					});
					mediaIds.push(materialized.mediaId);
				}

				tasksStore.patch(clientTaskId, {
					status: "succeeded",
					mediaAssetIds: mediaIds,
					progressPercent: 100,
				});

				return {
					success: true,
					undoable: true,
					message: `Generated ${mediaIds.length} image${mediaIds.length === 1 ? "" : "s"} and added to Media library. mediaIds: ${mediaIds.join(", ")}. Pass any of these into genai_generate_video's references[] to use as first_frame / last_frame / reference.`,
					data: { mediaIds, batchId: clientTaskId },
				};
			} catch (err) {
				const msg =
					err instanceof OpenAIImageApiKeyMissingError
						? err.message
						: err instanceof Error
							? err.message
							: "Image generation failed.";
				tasksStore.patch(clientTaskId, {
					status: "failed",
					errorMessage: msg,
				});
				return { success: false, message: msg };
			}
		},
	};
}
