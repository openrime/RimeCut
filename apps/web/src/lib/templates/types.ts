import type { TScene } from "@/lib/timeline/types";
import type { TimelineElement } from "@/lib/timeline/types";
import type { Effect } from "@/lib/effects/types";
import type { MediaAsset } from "@/lib/media/types";
import type { PanoramicMetadata } from "@/services/storage/types";

// ---------------------------------------------------------------------------
// Template Category
// ---------------------------------------------------------------------------

export type TemplateCategory =
	// Packaging
	| "intro"
	| "outro"
	| "lower-third"
	| "title-card"
	| "end-card"
	| "bumper"
	| "countdown"
	// Social Media
	| "social-story"
	| "social-post"
	| "social-cover"
	| "social-ad"
	// Content
	| "text-animation"
	| "logo-reveal"
	| "photo-slideshow"
	| "split-screen"
	| "picture-in-picture"
	| "quote"
	// Info Display
	| "data-visualization"
	| "chart-animation"
	| "infographic"
	| "list-reveal"
	| "comparison"
	// Background & Decoration
	| "background"
	| "overlay"
	| "frame"
	| "watermark";

export type AspectRatio = "16:9" | "9:16" | "1:1" | "3:4" | "4:5";

// ---------------------------------------------------------------------------
// Template Parameter System
// ---------------------------------------------------------------------------

export type TemplateParamType =
	| "text"
	| "number"
	| "color"
	| "image"
	| "video"
	| "font"
	| "duration"
	| "select"
	| "boolean";

export type TemplateParamValue = string | number | boolean;

export type BindingTarget =
	| { type: "element-prop"; elementId: string; path: string }
	| {
			type: "effect-param";
			elementId: string;
			effectId: string;
			paramKey: string;
	  }
	| { type: "track-prop"; trackId: string; path: string }
	| { type: "scene-prop"; path: string };

export interface ParamBinding {
	target: BindingTarget;
	transform?: string;
}

export interface TemplateParamDefinition {
	key: string;
	label: string;
	type: TemplateParamType;
	default: TemplateParamValue;

	min?: number;
	max?: number;
	step?: number;
	options?: { label: string; value: string }[];

	bindings: ParamBinding[];

	group?: string;
	description?: string;
	placeholder?: string;
}

// ---------------------------------------------------------------------------
// Template Asset
// ---------------------------------------------------------------------------

export interface TemplateAsset {
	id: string;
	type: "image" | "video" | "audio" | "font" | "lut";
	name: string;
	url?: string;
	embedded?: string;
	localPath?: string;
	/**
	 * Project whose OPFS media-files directory still holds this asset's bytes.
	 * Durable cross-session fallback for assets too large to embed: `url` is a
	 * session-scoped blob: that dies on reload, this origin does not.
	 */
	sourceProjectId?: string;
	placeholder: boolean;
	size?: number;
	mimeType?: string;
	panoramic?: PanoramicMetadata;
	gyro?: MediaAsset["gyro"];
}

// ---------------------------------------------------------------------------
// Template Definition
// ---------------------------------------------------------------------------

export interface TemplateDefinition {
	id: string;
	version: number;

	name: string;
	description: string;
	thumbnail: string;
	previewVideo?: string;
	tags: string[];

	category: TemplateCategory;
	subcategory?: string;

	level: "template" | "clip" | "preset";
	duration: number;
	aspectRatio: AspectRatio;

	params: TemplateParamDefinition[];

	scene: TScene;
	elements?: TimelineElement[];
	effectChain?: Effect[];

	assets: TemplateAsset[];

	source: "builtin" | "community" | "remote";
	author?: string;
	license?: string;
	createdAt: string;
	minAppVersion?: string;
	basePath?: string;
}

// ---------------------------------------------------------------------------
// Template Filter
// ---------------------------------------------------------------------------

export interface TemplateFilter {
	category?: TemplateCategory;
	level?: "template" | "clip" | "preset";
	tags?: string[];
	aspectRatio?: AspectRatio;
	source?: "builtin" | "community" | "remote";
	search?: string;
}

// ---------------------------------------------------------------------------
// Template Meta (stored on instantiated scenes)
// ---------------------------------------------------------------------------

export interface TemplateMeta {
	templateId: string;
	appliedParams: Record<string, TemplateParamValue>;
	/** Bindings remapped to this scene instance, retained across save/reopen. */
	parameterDefinitions?: TemplateParamDefinition[];
}

// ---------------------------------------------------------------------------
// Resolved Asset (after loading)
// ---------------------------------------------------------------------------

export interface ResolvedAsset {
	id: string;
	type: TemplateAsset["type"];
	dataUri?: string;
	objectUrl?: string;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export interface BindingValidationResult {
	paramKey: string;
	bindingIndex: number;
	target: BindingTarget;
	valid: boolean;
	error?: string;
}
