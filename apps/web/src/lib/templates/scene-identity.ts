import type { TScene } from "@/lib/timeline/types";

export function isTemplateScene(
	scene: Pick<TScene, "templateMeta"> | null | undefined,
): boolean {
	const templateId = scene?.templateMeta?.templateId;
	return typeof templateId === "string" && templateId.trim().length > 0;
}
