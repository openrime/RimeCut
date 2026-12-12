import {
	hydrateSceneDates,
	projectTimelineScenePayloads,
} from "@/core/managers/headless-project-adapter";
import type { ProjectDocument } from "@rimecut/api/headless";
import type { TProject } from "@/lib/project/types";
import { forkProjectDocumentJson } from "rimecut-wasm";
import { CURRENT_PROJECT_VERSION } from "@/services/storage/migrations";
import { projectProviderLocks } from "@/lib/project/provider-migration";
import { TICKS_PER_SECOND, type MediaTime } from "@/lib/wasm";
import { parseProjectFile } from "./project-file";

/** Canonical document stays intact; these fields are only the editor projection. */
export function importProjectFile(
	text: string,
	projectId: string,
	now = Date.now(),
): TProject {
	const source = parseProjectFile(text);
	const document = JSON.parse(
		forkProjectDocumentJson(
			JSON.stringify(source),
			JSON.stringify({
				projectId,
				title: source.metadata.title,
				createdAtMs: now,
				updatedAtMs: now,
			}),
		),
	) as ProjectDocument;
	const scenes = projectTimelineScenePayloads(document).map((payload) =>
		hydrateSceneDates({
			...payload,
			createdAt: new Date(payload.createdAt ?? now),
			updatedAt: new Date(payload.updatedAt ?? now),
		}),
	);
	if (scenes.length === 0) throw new Error("Project has no editable scenes");
	const render = document.renderSettings;
	return {
		metadata: {
			id: document.projectId,
			name: document.metadata.title,
			createdAt: new Date(now),
			updatedAt: new Date(now),
			duration: Math.round(
				(document.timeline.durationMicroseconds * TICKS_PER_SECOND) / 1_000_000,
			) as MediaTime,
		},
		scenes,
		currentSceneId:
			scenes.find((scene) => scene.id === document.currentSceneId)?.id ??
			scenes[0].id,
		settings: {
			fps: {
				numerator: document.timeline.frameRateNumerator,
				denominator: document.timeline.frameRateDenominator,
			},
			canvasSize: {
				width: render?.width ?? 1920,
				height: render?.height ?? 1080,
			},
			background: (render?.background ?? {
				type: "color",
				color: "#000000",
			}) as TProject["settings"]["background"],
			...(render?.canvasSizeMode
				? { canvasSizeMode: render.canvasSizeMode }
				: {}),
			...(render?.extensions ? { extensions: render.extensions } : {}),
			...(render?.originalCanvasSize !== undefined
				? { originalCanvasSize: render.originalCanvasSize }
				: {}),
			...(render?.lastCustomCanvasSize !== undefined
				? { lastCustomCanvasSize: render.lastCustomCanvasSize }
				: {}),
		},
		version: CURRENT_PROJECT_VERSION,
		projectSchemaVersion: 2,
		providers: projectProviderLocks(document.providers),
		headlessDocumentBundle: { bundleVersion: 1, document },
	};
}
