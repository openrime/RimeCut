"use client";

import { Separator } from "@/components/ui/separator";
import { type Tab, useAssetsPanelStore } from "@/stores/assets-panel-store";
import { TabBar } from "./tabbar";
import { Captions } from "./views/captions";
import { MediaView } from "./views/assets";
import { SettingsView } from "./views/settings";
import { SoundsView } from "./views/sounds";
import { GenAIView } from "./views/genai";
import { StickersView } from "./views/stickers";
import { TextView } from "./views/text";
import { EffectsView } from "./views/effects";
import { LutsView } from "./views/luts";
import { TransitionsView } from "./views/transitions";
import { MovementView } from "./views/movement";
import { TemplatesView } from "./views/templates";

export function AssetsPanel() {
	const { activeTab } = useAssetsPanelStore();

	const viewMap: Record<Tab, React.ReactNode> = {
		templates: <TemplatesView />,
		media: <MediaView />,
		sounds: <SoundsView />,
		genai: <GenAIView />,
		text: <TextView />,
		stickers: <StickersView />,
		effects: <EffectsView />,
		lut: <LutsView />,
		transitions: <TransitionsView />,
		movement: <MovementView />,
		captions: <Captions />,
		settings: <SettingsView />,
	};

	return (
		<div
			data-testid="desktop-assets-panel"
			className="panel bg-background flex h-full rounded-sm border overflow-hidden"
		>
			<TabBar />
			<Separator orientation="vertical" />
			<div className="flex-1 overflow-hidden">{viewMap[activeTab]}</div>
		</div>
	);
}
