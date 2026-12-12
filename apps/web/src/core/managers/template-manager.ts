import type { EditorCore } from "@/core";
import type {
	TScene,
	TimelineElement,
	TimelineTrack,
	TemplateClipElement,
	TextElement,
	VideoElement,
	ImageElement,
} from "@/lib/timeline/types";
import type { TProject } from "@/lib/project/types";
import type {
	TemplateDefinition,
	TemplateFilter,
	TemplateParamValue,
	TemplateMeta,
} from "@/lib/templates/types";
import { TemplateStore } from "@/lib/templates/store";
import { ParamResolver } from "@/lib/templates/param-resolver";
import { AssetResolver } from "@/lib/templates/asset-resolver";
import { extractAssets } from "@/lib/templates/extract-assets";
import { evictTemplatePreview } from "@/lib/templates/preview-source";
import { storageService } from "@/services/storage/service";
import { generateUUID } from "@/utils/id";
import { type MediaTime, ZERO_MEDIA_TIME } from "@/lib/wasm";
import {
	buildEffectParamPath,
	parseEffectParamPath,
} from "@/lib/animation/effect-param-channel";
import {
	buildMaskParamPath,
	parseMaskParamPath,
} from "@/lib/animation/mask-param-channel";
import {
	loadUserTemplates,
	saveUserTemplate as persistUserTemplate,
	deleteUserTemplate as removeUserTemplateFromDB,
} from "@/lib/templates/user-template-db";

export class TemplateManager {
	readonly store: TemplateStore;
	readonly paramResolver: ParamResolver;
	readonly assetResolver: AssetResolver;

	constructor(private editor: EditorCore) {
		this.store = new TemplateStore();
		this.paramResolver = new ParamResolver();
		this.assetResolver = new AssetResolver();
	}

	// -----------------------------------------------------------------------
	// Query
	// -----------------------------------------------------------------------

	listTemplates(filter?: TemplateFilter): TemplateDefinition[] {
		return filter ? this.store.query(filter) : this.store.getAll();
	}

	getTemplate(id: string): TemplateDefinition | null {
		return this.store.get(id);
	}

	searchTemplates(
		query: string,
		options?: { category?: string; aspectRatio?: string },
	): TemplateDefinition[] {
		return this.store.query({
			search: query,
			category: options?.category as TemplateFilter["category"],
			aspectRatio: options?.aspectRatio as TemplateFilter["aspectRatio"],
		});
	}

	// -----------------------------------------------------------------------
	// Instantiation — full template → project
	// -----------------------------------------------------------------------

	createProjectFromTemplate(
		templateId: string,
		params?: Record<string, TemplateParamValue>,
	): TProject | null {
		const template = this.store.get(templateId);
		if (!template) return null;

		const scene = this.instantiateScene(template, params);
		const meta: TemplateMeta = {
			templateId,
			appliedParams: params ?? {},
		};
		scene.templateMeta = meta;

		return {
			metadata: {
				id: generateUUID(),
				name: template.name,
				// TemplateDefinition.duration is already MediaTime ticks.
				duration: template.duration as MediaTime,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			scenes: [scene],
			currentSceneId: scene.id,
			settings: {
				fps: 30 as unknown as import("rimecut-wasm").FrameRate,
				canvasSize: aspectRatioToCanvasSize(template.aspectRatio),
				background: { type: "color", color: "#000000" },
			},
			version: 1,
		};
	}

	// -----------------------------------------------------------------------
	// Instantiation — insert as new scene
	// -----------------------------------------------------------------------

	insertTemplateScene(
		templateId: string,
		params?: Record<string, TemplateParamValue>,
	): TScene | null {
		const template = this.store.get(templateId);
		if (!template) return null;

		const scene = this.instantiateScene(template, params);
		scene.isMain = false;
		const meta: TemplateMeta = {
			templateId,
			appliedParams: params ?? {},
		};
		scene.templateMeta = meta;

		return scene;
	}

	// -----------------------------------------------------------------------
	// Instantiation — insert clip elements into track
	// -----------------------------------------------------------------------

	insertTemplateClip(
		templateId: string,
		_trackId: string,
		insertTime: MediaTime,
		params?: Record<string, TemplateParamValue>,
	): TemplateClipElement | null {
		const template = this.store.get(templateId);
		if (!template) return null;

		const appliedValues = params ?? {};
		let scene = structuredClone(template.scene);

		if (template.params.length > 0) {
			scene = this.paramResolver.applyParams(
				scene,
				template.params,
				appliedValues,
			);
		}

		const editableTexts = collectEditableTextsFromScene(scene);
		const replaceableMedia = collectReplaceableMediaFromScene(scene);

		const clip: TemplateClipElement = {
			id: generateUUID(),
			type: "template-clip",
			name: template.name,
			templateId,
			templateScene: scene,
			templateMeta: {
				name: template.name,
				thumbnail: template.thumbnail,
				editableTexts,
				replaceableMedia,
			},
			textOverrides: {},
			mediaOverrides: {},
			startTime: insertTime,
			// TemplateDefinition.duration is MediaTime ticks (stamped by
			// computeSceneDuration and consumed as ticks by formatDuration);
			// it must never pass through mediaTimeFromSeconds.
			duration: template.duration as MediaTime,
			trimStart: ZERO_MEDIA_TIME,
			trimEnd: ZERO_MEDIA_TIME,
			params: {},
		};
		return clip;
	}

	// -----------------------------------------------------------------------
	// Instantiation — apply preset to existing element
	// -----------------------------------------------------------------------

	applyTemplatePreset(templateId: string, elementId: string): boolean {
		const template = this.store.get(templateId);
		if (!template || !template.effectChain) return false;

		const scene = this.editor.scenes.getActiveSceneOrNull();
		if (!scene) return false;

		const allTracks = [
			scene.tracks.main,
			...scene.tracks.overlay,
		] as TimelineTrack[];

		for (const track of allTracks) {
			for (const element of track.elements) {
				if (element.id === elementId && "effects" in element) {
					const effects = structuredClone(template.effectChain);
					for (const effect of effects) {
						effect.id = generateUUID();
					}
					(element as { effects: unknown[] }).effects = [
						...((element as { effects?: unknown[] }).effects ?? []),
						...effects,
					];
					return true;
				}
			}
		}

		return false;
	}

	// -----------------------------------------------------------------------
	// User templates
	// -----------------------------------------------------------------------

	async loadUserTemplatesFromDB(): Promise<void> {
		try {
			const templates = await loadUserTemplates();
			for (const t of templates) {
				this.store.register(t);
			}
		} catch {
			// IDB unavailable — silent fallback
		}
	}

	async saveAsTemplate(
		scene: TScene,
		metadata: Partial<TemplateDefinition>,
	): Promise<TemplateDefinition> {
		const templateId = metadata.id ?? `tpl-user-${generateUUID()}`;
		// Asset packaging requires the project's media storage (OPFS). Without an
		// active project there is no way to resolve mediaIds — fail loudly so the
		// caller can surface the problem instead of silently shipping a template
		// whose media references dangle.
		const activeProject = this.editor.project.getActive();
		if (!metadata.assets && !activeProject) {
			throw new Error(
				"Cannot collect template assets: no active project to resolve media from",
			);
		}

		const assets =
			metadata.assets ??
			(await extractAssets({
				scene,
				projectId: activeProject.metadata.id,
				loadMediaAsset: (projectId, id) =>
					storageService.loadMediaAsset({ projectId, id }),
			}));

		const template: TemplateDefinition = {
			version: 1,
			name: metadata.name ?? scene.name,
			description: metadata.description ?? "",
			thumbnail: metadata.thumbnail ?? "",
			tags: metadata.tags ?? [],
			category: metadata.category ?? "intro",
			level: metadata.level ?? "template",
			duration: metadata.duration ?? 0,
			aspectRatio: metadata.aspectRatio ?? "16:9",
			params: metadata.params ?? [],
			scene: structuredClone(scene),
			assets,
			author: metadata.author,
			...metadata,
			createdAt: new Date().toISOString(),
			id: templateId,
			source: "community" as const,
		};

		// Missing posters fill progressively in visible cards; explicit artwork stays intact.

		this.store.register(template);
		try {
			await persistUserTemplate(template);
		} catch {
			// IDB unavailable — keep the in-memory template usable.
		}
		return template;
	}

	async deleteUserTemplate(id: string): Promise<void> {
		// The in-memory store must drop the template too — the panel lists
		// from it; without unregister the row survives until a reload
		// re-reads IndexedDB.
		this.store.unregister(id);
		evictTemplatePreview(id);
		try {
			await removeUserTemplateFromDB(id);
		} catch {
			// IDB unavailable — silent fallback
		}
	}

	async updateUserTemplate(template: TemplateDefinition): Promise<void> {
		this.store.register(template);
		try {
			await persistUserTemplate(template);
		} catch {
			// IDB unavailable — silent fallback
		}
	}

	// -----------------------------------------------------------------------
	// Registration
	// -----------------------------------------------------------------------

	registerBuiltinTemplates(templates: TemplateDefinition[]): void {
		for (const template of templates) {
			this.store.register(template);
		}
	}

	// -----------------------------------------------------------------------
	// Internal helpers
	// -----------------------------------------------------------------------

	private instantiateScene(
		template: TemplateDefinition,
		params?: Record<string, TemplateParamValue>,
	): TScene {
		const appliedValues = params ?? {};
		let scene = structuredClone(template.scene);

		if (template.params.length > 0) {
			scene = this.paramResolver.applyParams(
				scene,
				template.params,
				appliedValues,
			);
		}

		scene = regenerateSceneIds(scene);
		scene.createdAt = new Date();
		scene.updatedAt = new Date();

		return scene;
	}
}

// ---------------------------------------------------------------------------
// Pure utility functions
// ---------------------------------------------------------------------------

function regenerateSceneIds(scene: TScene): TScene {
	const idMap = new Map<string, string>();
	function newId(oldId: string): string {
		if (!idMap.has(oldId)) idMap.set(oldId, generateUUID());
		return idMap.get(oldId) ?? oldId;
	}
	function remapAnimations(element: TimelineElement): void {
		if (!element.animations) return;
		for (const [path, channel] of Object.entries(element.animations)) {
			const effectPath = parseEffectParamPath({ propertyPath: path });
			if (effectPath) {
				const mapped = idMap.get(effectPath.effectId);
				if (mapped) {
					element.animations[
						buildEffectParamPath({
							effectId: mapped,
							paramKey: effectPath.paramKey,
						})
					] = channel;
					delete element.animations[path];
				}
				continue;
			}
			const maskPath = parseMaskParamPath({ propertyPath: path });
			if (maskPath) {
				const mapped = idMap.get(maskPath.maskId);
				if (mapped) {
					element.animations[
						buildMaskParamPath({ maskId: mapped, paramKey: maskPath.paramKey })
					] = channel;
					delete element.animations[path];
				}
			}
		}
	}
	function processScene(current: TScene): void {
		current.id = newId(current.id);
		const tracks: TimelineTrack[] = [
			current.tracks.main,
			...current.tracks.overlay,
			...current.tracks.audio,
		];
		for (const track of tracks) {
			track.id = newId(track.id);
			for (const element of track.elements) {
				element.id = newId(element.id);
				if ("effects" in element && element.effects)
					for (const effect of element.effects) effect.id = newId(effect.id);
				if ("masks" in element && element.masks)
					for (const mask of element.masks) mask.id = newId(mask.id);
				if (element.type === "template-clip") {
					processScene(element.templateScene);
					element.templateMeta.editableTexts =
						element.templateMeta.editableTexts.map((item) => ({
							...item,
							elementId: idMap.get(item.elementId) ?? item.elementId,
						}));
					element.templateMeta.replaceableMedia =
						element.templateMeta.replaceableMedia.map((item) => ({
							...item,
							elementId: idMap.get(item.elementId) ?? item.elementId,
						}));
				}
				remapAnimations(element);
			}
		}
		if (current.tracks.main.transitions)
			for (const transition of current.tracks.main.transitions) {
				transition.id = newId(transition.id);
				transition.elementAId =
					idMap.get(transition.elementAId) ?? transition.elementAId;
				transition.elementBId =
					idMap.get(transition.elementBId) ?? transition.elementBId;
			}
	}
	processScene(scene);
	return scene;
}

function _regenerateElementIds(elements: TimelineElement[]): TimelineElement[] {
	for (const element of elements) {
		element.id = generateUUID();
		if ("effects" in element && element.effects) {
			for (const effect of element.effects) {
				effect.id = generateUUID();
			}
		}
		if ("masks" in element && element.masks) {
			for (const mask of element.masks) {
				mask.id = generateUUID();
			}
		}
	}
	return elements;
}

function _offsetElementTimes(
	elements: TimelineElement[],
	offset: number,
): void {
	for (const element of elements) {
		(element as { startTime: number }).startTime += offset;
	}
}

function aspectRatioToCanvasSize(ratio: string): {
	width: number;
	height: number;
} {
	switch (ratio) {
		case "9:16":
			return { width: 1080, height: 1920 };
		case "1:1":
			return { width: 1080, height: 1080 };
		case "4:5":
			return { width: 1080, height: 1350 };
		default:
			return { width: 1920, height: 1080 };
	}
}

function collectEditableTextsFromScene(
	scene: TScene,
): TemplateClipElement["templateMeta"]["editableTexts"] {
	const marked: TemplateClipElement["templateMeta"]["editableTexts"] = [];
	const all: TemplateClipElement["templateMeta"]["editableTexts"] = [];
	const scanTrack = (track: TimelineTrack) => {
		for (const el of track.elements) {
			if (el.type === "text") {
				const entry = {
					elementId: el.id,
					name: el.name,
					currentText: String(
						(el.params as Record<string, unknown>).content ?? "",
					),
				};
				all.push(entry);
				if ((el as TextElement).editable) {
					marked.push(entry);
				}
			}
		}
	};
	scanTrack(scene.tracks.main);
	for (const track of scene.tracks.overlay) {
		scanTrack(track);
	}
	return marked.length > 0 ? marked : all;
}

function collectReplaceableMediaFromScene(
	scene: TScene,
): TemplateClipElement["templateMeta"]["replaceableMedia"] {
	const marked: TemplateClipElement["templateMeta"]["replaceableMedia"] = [];
	const all: TemplateClipElement["templateMeta"]["replaceableMedia"] = [];
	const scanTrack = (track: TimelineTrack) => {
		if (track.type !== "video") return;
		for (const el of track.elements) {
			if (el.type === "video" || el.type === "image") {
				const entry = {
					elementId: el.id,
					name: el.name,
					type: el.type as "video" | "image",
					currentAsset: (el as VideoElement | ImageElement).mediaId,
				};
				all.push(entry);
				if (
					(el.type === "video" && (el as VideoElement).replaceable) ||
					(el.type === "image" && (el as ImageElement).replaceable)
				) {
					marked.push(entry);
				}
			}
		}
	};
	scanTrack(scene.tracks.main);
	for (const track of scene.tracks.overlay) {
		scanTrack(track);
	}
	return marked.length > 0 ? marked : all;
}
