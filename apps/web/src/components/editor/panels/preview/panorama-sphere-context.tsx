"use client";

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useState,
} from "react";
import type { ReactNode } from "react";
import type { MediaSource } from "@rimecut/api";
import { useEditor } from "@/hooks/use-editor";
import type { MediaAsset } from "@/lib/media/types";
import { hasEquirectangularVideoMetadata } from "@/lib/panorama/spherical-video";
import { PanoramaCameraControlsProvider } from "./panorama-handles";
import {
	resolvePanoramaSphereSelection,
	type SelectedTimelineClip,
} from "./panorama-sphere-selection";

export interface PanoramaSphereState {
	readonly sphereAvailable: boolean;
	readonly sphereOpen: boolean;
	readonly sphereSelectionKey: string | null;
	readonly selectedClip: SelectedTimelineClip | undefined;
	readonly sphereAsset: MediaAsset | undefined;
	readonly toggleSphere: () => void;
	readonly closeSphere: () => void;
}

const DEFAULT_PANORAMA_SPHERE_STATE: PanoramaSphereState = {
	sphereAvailable: false,
	sphereOpen: false,
	sphereSelectionKey: null,
	selectedClip: undefined,
	sphereAsset: undefined,
	toggleSphere: () => {},
	closeSphere: () => {},
};

export const PanoramaSphereContext = createContext<PanoramaSphereState>(
	DEFAULT_PANORAMA_SPHERE_STATE,
);

export function usePanoramaSphere(): PanoramaSphereState {
	return useContext(PanoramaSphereContext);
}

export function PanoramaSphereProvider({ children }: { children: ReactNode }) {
	const editor = useEditor();
	const activeProject = useEditor((e) => e.project.getActiveOrNull());
	const activeScene = useEditor((e) => e.scenes.getActiveSceneOrNull());
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const selectedElements = useEditor((e) => e.selection.getSelectedElements());
	const selectedTransition = useEditor((e) =>
		e.selection.getSelectedTransition(),
	);
	const [verifiedErp, setVerifiedErp] = useState<MediaSource>();

	const { selectedClip, erpSource, sphereAsset, sphereSelectionKey } =
		activeProject && activeScene
			? resolvePanoramaSphereSelection({
					projectId: activeProject.metadata.id,
					sceneId: activeScene.id,
					selectedElements,
					selectedTransition,
					resolveSelectedClip: (elements) =>
						editor.timeline.getElementsWithTracks({ elements })[0],
					mediaAssets,
					verifiedErp,
				})
			: {
					selectedClip: undefined,
					erpSource: undefined,
					sphereAsset: undefined,
					sphereSelectionKey: null,
				};

	useEffect(() => {
		if (!erpSource) return;
		let current = true;
		void hasEquirectangularVideoMetadata(erpSource).then((verified) => {
			if (current) setVerifiedErp(verified ? erpSource : undefined);
		});
		return () => {
			current = false;
		};
	}, [erpSource]);

	const [sphere, setSphere] = useState({
		key: sphereSelectionKey,
		open: false,
	});
	if (sphere.key !== sphereSelectionKey) {
		setSphere({ key: sphereSelectionKey, open: false });
	}

	const sphereAvailable = sphereSelectionKey !== null;
	const sphereOpen = sphere.key === sphereSelectionKey && sphere.open;

	const toggleSphere = useCallback(() => {
		if (!sphereSelectionKey) return;
		setSphere((current) => ({
			key: sphereSelectionKey,
			open: !(current.key === sphereSelectionKey && current.open),
		}));
	}, [sphereSelectionKey]);

	const closeSphere = useCallback(() => {
		setSphere({ key: sphereSelectionKey, open: false });
	}, [sphereSelectionKey]);

	const value = useMemo<PanoramaSphereState>(
		() => ({
			sphereAvailable,
			sphereOpen,
			sphereSelectionKey,
			selectedClip,
			sphereAsset,
			toggleSphere,
			closeSphere,
		}),
		[
			sphereAvailable,
			sphereOpen,
			sphereSelectionKey,
			selectedClip,
			sphereAsset,
			toggleSphere,
			closeSphere,
		],
	);

	return (
		<PanoramaSphereContext.Provider value={value}>
			<PanoramaCameraControlsProvider enabled={sphereAvailable}>
				{children}
			</PanoramaCameraControlsProvider>
		</PanoramaSphereContext.Provider>
	);
}
