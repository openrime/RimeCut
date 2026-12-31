"use client";

import { useMemo, useSyncExternalStore } from "react";
import { useLayoutMode } from "@/hooks/use-layout-mode";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	createSectionGroupController,
	SectionGroupProvider,
} from "@/components/section";
import { useEditor } from "@/hooks/use-editor";
import { useElementSelection } from "@/hooks/timeline/element/use-element-selection";
import { usePropertiesStore } from "./stores/properties-store";
import { getPropertiesConfig, type PropertiesTabDef } from "./registry";
import { TransitionPropertiesPanel } from "./transition-properties-panel";
import { cn } from "@/utils/ui";
import { EmptyView } from "./empty-view";
import { PluginHostProvider } from "@/lib/plugins/host-provider";
import { useT } from "@/lib/i18n";

export function PropertiesPanel() {
	const editor = useEditor();
	const activeScene = useEditor((e) => e.scenes.getActiveSceneOrNull());
	const layout = useLayoutMode();
	useEditor((e) => e.media.getAssets());
	const { selectedElements } = useElementSelection();
	const selectedTransition = useEditor((e) =>
		e.selection.getSelectedTransition(),
	);
	const { activeTabPerType, tabActivationNonce, setActiveTab } =
		usePropertiesStore();
	// Plugin tabs ship their label as a `plugin.<id>.tab.label` key; the
	// absolute-key path in `useT` returns non-plugin literals untouched.
	// Call this alongside the other hooks — never after a conditional
	// return — or React trips a "rendered more hooks than during the
	// previous render" invariant on element-selection changes.
	const t = useT("editor.panels");

	if (selectedTransition) {
		return <TransitionPropertiesPanel transitionRef={selectedTransition} />;
	}

	if (selectedElements.length === 0) {
		return (
			<div className="panel bg-background flex h-full flex-col items-center justify-center overflow-hidden rounded-sm border">
				<EmptyView />
			</div>
		);
	}

	if (selectedElements.length > 1) {
		return (
			<div className="panel bg-background flex h-full flex-col items-center justify-center overflow-hidden rounded-sm border">
				<p className="text-muted-foreground text-sm">
					{t("properties.multi_selected", { count: selectedElements.length })}
				</p>
			</div>
		);
	}

	const mediaAssets = editor.media.getAssets();

	const elementsWithTracks = editor.timeline.getElementsWithTracks({
		elements: selectedElements,
	});
	const elementWithTrack = elementsWithTracks[0];

	// A selection that no longer resolves to a track element (e.g. refs from
	// a previous project surviving a same-session reload) must not blank the
	// whole panel; show the empty state instead.
	if (!elementWithTrack) {
		return (
			<div className="panel bg-background flex h-full flex-col items-center justify-center overflow-hidden rounded-sm border">
				<EmptyView />
			</div>
		);
	}

	const { element, track } = elementWithTrack;
	const config = getPropertiesConfig({
		element,
		mediaAssets,
		activeScene,
		layout,
	});
	if (!config) return null;
	const visibleTabs = config.tabs;

	const tabStateKey =
		config.defaultTab === "panorama" ? element.id : element.type;
	const storedTabId = activeTabPerType[tabStateKey];
	const isStoredTabVisible = visibleTabs.some((t) => t.id === storedTabId);
	const activeTabId = isStoredTabVisible ? storedTabId : config.defaultTab;
	const activeTab =
		visibleTabs.find((t) => t.id === activeTabId) ??
		visibleTabs.find((t) => t.id === config.defaultTab) ??
		visibleTabs[0];

	if (!activeTab) return null;

	return (
		<PropertiesPanelTabs
			elementId={element.id}
			trackId={track.id}
			tabStateKey={tabStateKey}
			visibleTabs={visibleTabs}
			activeTab={activeTab}
			tabActivationNonce={tabActivationNonce}
			setActiveTab={setActiveTab}
		/>
	);
}

export function PropertiesPanelTabs({
	elementId,
	trackId,
	tabStateKey,
	visibleTabs,
	activeTab,
	tabActivationNonce,
	setActiveTab,
}: {
	elementId: string;
	trackId: string;
	tabStateKey: string;
	visibleTabs: readonly PropertiesTabDef[];
	activeTab: PropertiesTabDef;
	tabActivationNonce: number;
	setActiveTab: (elementType: string, tabId: string) => void;
}) {
	const t = useT("editor.panels");
	const sectionGroupScopeKey = `${elementId}:${activeTab.id}:${tabActivationNonce}`;
	const sectionGroup = useMemo(
		() => createSectionGroupController(sectionGroupScopeKey),
		[sectionGroupScopeKey],
	);
	const sectionGroupState = useSyncExternalStore(
		sectionGroup.subscribe,
		sectionGroup.getSnapshot,
		sectionGroup.getSnapshot,
	);

	const handleTabClick = (tabId: string) => {
		if (tabId === activeTab.id) {
			sectionGroup.toggleAll();
			return;
		}
		setActiveTab(tabStateKey, tabId);
	};

	return (
		<div className="panel bg-background flex h-full overflow-hidden rounded-sm border">
			<TooltipProvider delayDuration={0}>
				<div className="flex shrink-0 flex-col gap-0.5 border-r p-1 scrollbar-hidden overflow-y-auto">
					{visibleTabs.map((tab) => {
						const isActive = tab.id === activeTab.id;
						const tabLabel = t(tab.label);
						const tooltipLabel =
							isActive && sectionGroupState.hasCollapsible
								? t(
										sectionGroupState.anyOpen
											? "properties.tab_collapse_all_tooltip"
											: "properties.tab_expand_all_tooltip",
										{ label: tabLabel },
									)
								: tabLabel;
						return (
							<Tooltip key={tab.id}>
								<TooltipTrigger asChild>
									<Button
										variant={isActive ? "secondary" : "ghost"}
										size="icon"
										onClick={() => handleTabClick(tab.id)}
										aria-pressed={isActive}
										aria-label={tabLabel}
										data-testid={`properties-tab-${tab.id}`}
										data-sections-state={
											isActive && sectionGroupState.hasCollapsible
												? sectionGroupState.anyOpen
													? "expanded"
													: "collapsed"
												: undefined
										}
										className={cn(
											"shrink-0",
											"h-8 w-8",
											!isActive && "text-muted-foreground",
										)}
									>
										{tab.icon}
									</Button>
								</TooltipTrigger>
								<TooltipContent side="right">{tooltipLabel}</TooltipContent>
							</Tooltip>
						);
					})}
				</div>
			</TooltipProvider>
			<ScrollArea className="flex-1 scrollbar-hidden">
				<SectionGroupProvider controller={sectionGroup}>
					<PluginHostProvider>
						{activeTab.content({ trackId })}
					</PluginHostProvider>
				</SectionGroupProvider>
			</ScrollArea>
		</div>
	);
}
