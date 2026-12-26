"use client";

import { useParams } from "next/navigation";
import {
	ResizablePanelGroup,
	ResizablePanel,
	ResizableHandle,
} from "@/components/ui/resizable";
import { AssetsPanel } from "@/components/editor/panels/assets";
import { PropertiesPanel } from "@/components/editor/panels/properties";
import { Timeline } from "@/components/editor/panels/timeline";
import { PreviewPanel } from "@/components/editor/panels/preview";
import { AgentPanel } from "@/components/editor/panels/agent";
import { EditorHeader } from "@/components/editor/editor-header";
import { EditorProvider } from "@/components/providers/editor-provider";
import { MigrationDialog } from "@/components/editor/dialogs/migration-dialog";
import { MediaAdmissionRejectionDialog } from "@/components/editor/dialogs/media-admission-rejection-dialog";
import { usePanelStore } from "@/stores/panel-store";
import { usePasteMedia } from "@/hooks/use-paste-media";
import { useLayoutMode } from "@/hooks/use-layout-mode";
import { MobileEditorLayout } from "@/components/editor/mobile/mobile-editor-layout";
import { useRef, useState } from "react";
import type { ImperativePanelHandle } from "react-resizable-panels";
import { useEditor } from "@/hooks/use-editor";
import {
	ArrowLeft01Icon,
	ArrowRight01Icon,
	Cancel01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Button } from "@/components/ui/button";
import { StatusBar } from "@/components/editor/status-bar";
import { useT } from "@/lib/i18n";
import { PANEL_CONFIG } from "@/lib/panels/layout";

export default function Editor() {
	const params = useParams();
	const projectId = params.project_id as string;
	const layoutMode = useLayoutMode();

	return (
		<EditorProvider projectId={projectId}>
			<div className="bg-background flex h-screen w-screen flex-col overflow-hidden">
				{layoutMode === "mobile" ? (
					<MobileEditorLayout />
				) : (
					<>
						<DegradedRendererBanner />
						<div className="min-h-0 min-w-0 flex-1">
							<EditorLayout />
						</div>
						<StatusBar />
					</>
				)}
				<MigrationDialog />
				<MediaAdmissionRejectionDialog />
			</div>
		</EditorProvider>
	);
}

function DegradedRendererBanner() {
	const isDegraded = useEditor((e) => e.renderer.isDegraded);
	const [dismissed, setDismissed] = useState(false);
	const t = useT("editor");
	if (!isDegraded || dismissed) return null;

	return (
		<div className="bg-accent border-b h-9 flex items-center justify-center gap-2 text-xs text-muted-foreground">
			<span>{t("banner.degraded_renderer")}</span>
			<Button
				variant="text"
				size="icon"
				className="p-0 w-auto [&_svg]:size-3.5"
				onClick={() => setDismissed(true)}
				aria-label={t("banner.dismiss")}
			>
				<HugeiconsIcon icon={Cancel01Icon} />
			</Button>
		</div>
	);
}

function EditorLayout() {
	usePasteMedia();
	const activeScene = useEditor((e) => e.scenes.getActiveSceneOrNull());
	const { panels, setPanel } = usePanelStore();
	const t = useT("editor.panels");
	const agentPanelRef = useRef<ImperativePanelHandle>(null);
	const agentExpandedSizeRef = useRef(
		panels.agent > 0 ? panels.agent : PANEL_CONFIG.panels.agent,
	);
	const isAgentCollapsed = panels.agent === 0;
	const toggleAgentLabel = t(
		isAgentCollapsed ? "agent.header.expand" : "agent.header.collapse",
	);

	const toggleAgentPanel = () => {
		const panel = agentPanelRef.current;
		if (!panel) return;
		if (panel.isCollapsed()) {
			panel.resize(agentExpandedSizeRef.current);
		} else {
			agentExpandedSizeRef.current = panel.getSize();
			panel.collapse();
		}
	};

	if (!activeScene) return null;

	return (
		<ResizablePanelGroup
			direction="horizontal"
			className="size-full gap-[0.18rem]"
		>
			<ResizablePanel
				ref={agentPanelRef}
				defaultSize={panels.agent}
				minSize={0}
				maxSize={35}
				collapsible
				collapsedSize={0}
				className="min-w-0"
				onResize={(size) => {
					if (size > 0) agentExpandedSizeRef.current = size;
					setPanel("agent", size);
				}}
			>
				<div
					id="desktop-agent-panel"
					data-testid="desktop-agent-panel"
					className="h-full pl-3 pb-3"
					inert={isAgentCollapsed}
				>
					<AgentPanel />
				</div>
			</ResizablePanel>

			<div className="relative w-px shrink-0">
				<ResizableHandle
					withHandle
					className="h-full"
					hitAreaMargins={{ fine: 2, coarse: 2 }}
				/>
				<Button
					variant="ghost"
					size="icon"
					className={`text-muted-foreground absolute top-1/2 z-20 h-7 w-3.5 -translate-y-1/2 rounded-sm p-0 hover:text-foreground [&_svg]:size-3.5 ${isAgentCollapsed ? "left-0" : "right-0"}`}
					data-testid="toggle-agent-panel"
					aria-controls="desktop-agent-panel"
					aria-expanded={!isAgentCollapsed}
					aria-label={toggleAgentLabel}
					title={toggleAgentLabel}
					onClick={toggleAgentPanel}
				>
					<HugeiconsIcon
						icon={isAgentCollapsed ? ArrowRight01Icon : ArrowLeft01Icon}
						aria-hidden="true"
					/>
				</Button>
			</div>

			<ResizablePanel
				defaultSize={100 - panels.agent}
				minSize={50}
				className="min-w-0"
			>
				<ResizablePanelGroup
					direction="vertical"
					className="size-full gap-[0.18rem]"
					onLayout={(sizes) => {
						setPanel("mainContent", sizes[0] ?? panels.mainContent);
						setPanel("timeline", sizes[1] ?? panels.timeline);
					}}
				>
					<ResizablePanel
						defaultSize={panels.mainContent}
						minSize={30}
						maxSize={85}
						className="min-h-0"
					>
						<ResizablePanelGroup
							direction="horizontal"
							className="size-full gap-[0.19rem] pr-3"
							onLayout={(sizes) => {
								setPanel("tools", sizes[0] ?? panels.tools);
								setPanel("preview", sizes[1] ?? panels.preview);
								setPanel("properties", sizes[2] ?? panels.properties);
							}}
						>
							<ResizablePanel
								defaultSize={panels.tools}
								minSize={15}
								maxSize={40}
								className="min-w-0"
							>
								<div className="flex h-full flex-col gap-1.5">
									<header
										data-testid="desktop-tools-header"
										className="panel bg-background text-foreground flex h-[3.4rem] min-w-0 shrink-0 items-center gap-1 rounded-sm border px-2"
									>
										<EditorHeader />
									</header>
									<div className="min-h-0 flex-1">
										<AssetsPanel />
									</div>
								</div>
							</ResizablePanel>

							<ResizableHandle withHandle />

							<ResizablePanel
								defaultSize={panels.preview}
								minSize={30}
								className="min-h-0 min-w-0 flex-1"
							>
								<PreviewPanel />
							</ResizablePanel>

							<ResizableHandle withHandle />

							<ResizablePanel
								defaultSize={panels.properties}
								minSize={15}
								maxSize={40}
								className="min-w-0"
							>
								<PropertiesPanel />
							</ResizablePanel>
						</ResizablePanelGroup>
					</ResizablePanel>

					<ResizableHandle withHandle />

					<ResizablePanel
						defaultSize={panels.timeline}
						minSize={15}
						maxSize={70}
						className="min-h-0 pr-3 pb-3"
					>
						<Timeline />
					</ResizablePanel>
				</ResizablePanelGroup>
			</ResizablePanel>
		</ResizablePanelGroup>
	);
}
