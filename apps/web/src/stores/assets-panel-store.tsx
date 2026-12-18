import type { ElementType } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
	AiMagicIcon,
	ArrowRightDoubleIcon,
	ClosedCaptionIcon,
	Folder03Icon,
	Happy01Icon,
	HeadphonesIcon,
	MagicWand05Icon,
	TextIcon,
	Settings01Icon,
	ColorsIcon,
	LayoutGridIcon,
	Rotate01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";

export const TAB_KEYS = [
	"media",
	"sounds",
	"genai",
	"text",
	"stickers",
	"effects",
	"lut",
	"transitions",
	"movement",
	"captions",
	"templates",
	"settings",
] as const;

export type Tab = (typeof TAB_KEYS)[number];

const createHugeiconsIcon =
	({ icon }: { icon: IconSvgElement }) =>
	({ className }: { className?: string }) => (
		<HugeiconsIcon icon={icon} className={className} />
	);

/**
 * Tab metadata used by the assets panel. `labelKey` is a namespace-scoped
 * i18n key (relative to `editor.panels`) — the visible label is resolved
 * with `useT("editor.panels")` at render time so switching UI locale
 * updates the tabbar without a store change.
 */
export const tabs = {
	templates: {
		icon: createHugeiconsIcon({ icon: LayoutGridIcon }),
		labelKey: "assets.tab.templates",
	},
	media: {
		icon: createHugeiconsIcon({ icon: Folder03Icon }),
		labelKey: "assets.tab.media",
	},
	sounds: {
		icon: createHugeiconsIcon({ icon: HeadphonesIcon }),
		labelKey: "assets.tab.sounds",
	},
	genai: {
		icon: createHugeiconsIcon({ icon: AiMagicIcon }),
		labelKey: "assets.tab.genai",
	},
	text: {
		icon: createHugeiconsIcon({ icon: TextIcon }),
		labelKey: "assets.tab.text",
	},
	stickers: {
		icon: createHugeiconsIcon({ icon: Happy01Icon }),
		labelKey: "assets.tab.stickers",
	},
	effects: {
		icon: createHugeiconsIcon({ icon: MagicWand05Icon }),
		labelKey: "assets.tab.effects",
	},
	lut: {
		icon: createHugeiconsIcon({ icon: ColorsIcon }),
		labelKey: "assets.tab.lut",
	},
	transitions: {
		icon: createHugeiconsIcon({ icon: ArrowRightDoubleIcon }),
		labelKey: "assets.tab.transitions",
	},
	movement: {
		icon: createHugeiconsIcon({ icon: Rotate01Icon }),
		labelKey: "assets.tab.movement",
	},
	captions: {
		icon: createHugeiconsIcon({ icon: ClosedCaptionIcon }),
		labelKey: "assets.tab.captions",
	},
	settings: {
		icon: createHugeiconsIcon({ icon: Settings01Icon }),
		labelKey: "assets.tab.settings",
	},
} satisfies Record<
	Tab,
	{ icon: ElementType<{ className?: string }>; labelKey: string }
>;

export type MediaViewMode = "grid" | "tree";
export type MediaSortKey = "name" | "type" | "duration" | "size";
export type MediaSortOrder = "asc" | "desc";

interface PersistedAssetsPanelState {
	mediaViewMode?: string;
	mediaSortBy?: MediaSortKey;
	mediaSortOrder?: MediaSortOrder;
}

export function normalizePersistedMediaViewMode(
	mode: string | undefined,
): MediaViewMode {
	return mode === "tree" || mode === "list" ? "tree" : "grid";
}

interface AssetsPanelStore {
	activeTab: Tab;
	setActiveTab: (tab: Tab) => void;
	highlightMediaId: string | null;
	requestRevealMedia: (mediaId: string) => void;
	clearHighlight: () => void;

	/* Media */
	mediaViewMode: MediaViewMode;
	setMediaViewMode: (mode: MediaViewMode) => void;
	mediaSortBy: MediaSortKey;
	mediaSortOrder: MediaSortOrder;
	setMediaSort: (key: MediaSortKey, order: MediaSortOrder) => void;
}

export const useAssetsPanelStore = create<AssetsPanelStore>()(
	persist(
		(set) => ({
			activeTab: "media",
			setActiveTab: (tab) => set({ activeTab: tab }),
			highlightMediaId: null,
			requestRevealMedia: (mediaId) =>
				set({ activeTab: "media", highlightMediaId: mediaId }),
			clearHighlight: () => set({ highlightMediaId: null }),
			mediaViewMode: "grid",
			setMediaViewMode: (mode) => set({ mediaViewMode: mode }),
			mediaSortBy: "name",
			mediaSortOrder: "asc",
			setMediaSort: (key, order) =>
				set({ mediaSortBy: key, mediaSortOrder: order }),
		}),
		{
			name: "assets-panel",
			version: 1,
			migrate: (persistedState) => {
				const state = persistedState as PersistedAssetsPanelState | undefined;
				return {
					mediaViewMode: normalizePersistedMediaViewMode(state?.mediaViewMode),
					mediaSortBy: state?.mediaSortBy ?? "name",
					mediaSortOrder: state?.mediaSortOrder ?? "asc",
				};
			},
			merge: (persistedState, currentState) => {
				const state = persistedState as PersistedAssetsPanelState | undefined;
				return {
					...currentState,
					...(state?.mediaSortBy ? { mediaSortBy: state.mediaSortBy } : {}),
					...(state?.mediaSortOrder
						? { mediaSortOrder: state.mediaSortOrder }
						: {}),
					...(state?.mediaViewMode
						? {
								mediaViewMode: normalizePersistedMediaViewMode(
									state.mediaViewMode,
								),
							}
						: {}),
				};
			},
			partialize: (state) => ({
				mediaViewMode: state.mediaViewMode,
				mediaSortBy: state.mediaSortBy,
				mediaSortOrder: state.mediaSortOrder,
			}),
		},
	),
);
