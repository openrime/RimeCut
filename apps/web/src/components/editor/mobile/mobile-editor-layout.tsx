"use client";

import {
	ResizablePanelGroup,
	ResizablePanel,
	ResizableHandle,
} from "@/components/ui/resizable";
import {
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
} from "@/components/ui/sheet";
import { AssetsPanel } from "@/components/editor/panels/assets";
import { PropertiesPanel } from "@/components/editor/panels/properties";
import { Timeline } from "@/components/editor/panels/timeline";
import { PreviewPanel } from "@/components/editor/panels/preview";
import { AgentChat } from "@/components/editor/panels/agent/agent-chat";
import { AgentInput } from "@/components/editor/panels/agent/agent-input";
import { AgentHeader } from "@/components/editor/panels/agent/agent-header";
import { AgentSettings } from "@/components/editor/panels/agent/agent-settings";
import { MobileHeader } from "./mobile-header";
import { useOrientation } from "@/hooks/use-orientation";
import { usePanelStore } from "@/stores/panel-store";
import { usePasteMedia } from "@/hooks/use-paste-media";
import { useT } from "@/lib/i18n";
import { useState } from "react";

export function MobileEditorLayout() {
	usePasteMedia();
	const orientation = useOrientation();
	const { mobileActiveSheet, setMobileActiveSheet } = usePanelStore();
	const t = useT("editor.panels");

	return (
		<div className="flex h-full flex-col">
			<div
				className="shrink-0"
				style={{ height: "env(safe-area-inset-top, 0px)" }}
			/>
			<MobileHeader
				onOpenAssets={() => setMobileActiveSheet("assets")}
				onOpenProperties={() => setMobileActiveSheet("properties")}
			/>

			<div className="min-h-0 flex-1">
				{orientation === "portrait" ? <PortraitLayout /> : <LandscapeLayout />}
			</div>

			<Sheet
				open={mobileActiveSheet === "assets"}
				onOpenChange={(open) => setMobileActiveSheet(open ? "assets" : null)}
			>
				<SheetContent side="bottom" className="h-[85vh] p-0">
					<SheetHeader className="border-b px-4 py-2">
						<SheetTitle className="text-sm">
							{t("assets.header.title")}
						</SheetTitle>
					</SheetHeader>
					<div className="h-full overflow-hidden">
						<AssetsPanel />
					</div>
				</SheetContent>
			</Sheet>

			<Sheet
				open={mobileActiveSheet === "properties"}
				onOpenChange={(open) =>
					setMobileActiveSheet(open ? "properties" : null)
				}
			>
				<SheetContent side="bottom" className="h-[85vh] p-0">
					<SheetHeader className="border-b px-4 py-2">
						<SheetTitle className="text-sm">
							{t("properties.header.title")}
						</SheetTitle>
					</SheetHeader>
					<div className="h-full overflow-hidden">
						<PropertiesPanel />
					</div>
				</SheetContent>
			</Sheet>
		</div>
	);
}

function PortraitLayout() {
	return (
		<ResizablePanelGroup
			direction="vertical"
			className="size-full gap-[0.18rem]"
		>
			<ResizablePanel defaultSize={40} minSize={20} className="min-h-0">
				<PreviewPanel />
			</ResizablePanel>

			<ResizableHandle withHandle />

			<ResizablePanel defaultSize={30} minSize={10} className="min-h-0">
				<Timeline />
			</ResizablePanel>

			<ResizableHandle withHandle />

			<ResizablePanel defaultSize={30} minSize={15} className="min-h-0">
				<AgentSection />
			</ResizablePanel>
		</ResizablePanelGroup>
	);
}

function LandscapeLayout() {
	return (
		<ResizablePanelGroup
			direction="horizontal"
			className="size-full gap-[0.18rem]"
		>
			<ResizablePanel defaultSize={60} minSize={40} className="min-w-0">
				<ResizablePanelGroup
					direction="vertical"
					className="size-full gap-[0.18rem]"
				>
					<ResizablePanel defaultSize={55} minSize={25} className="min-h-0">
						<PreviewPanel />
					</ResizablePanel>

					<ResizableHandle withHandle />

					<ResizablePanel defaultSize={45} minSize={15} className="min-h-0">
						<Timeline />
					</ResizablePanel>
				</ResizablePanelGroup>
			</ResizablePanel>

			<ResizableHandle withHandle />

			<ResizablePanel defaultSize={40} minSize={25} className="min-w-0">
				<AgentSection />
			</ResizablePanel>
		</ResizablePanelGroup>
	);
}

function AgentSection() {
	const [view, setView] = useState<"chat" | "settings">("chat");

	return (
		<div className="panel bg-background flex h-full flex-col overflow-hidden rounded-sm border">
			<AgentHeader
				isSettingsOpen={view === "settings"}
				onToggleSettings={() =>
					setView((v) => (v === "chat" ? "settings" : "chat"))
				}
			/>
			{view === "chat" ? (
				<>
					<AgentChat />
					<AgentInput />
				</>
			) : (
				<AgentSettings />
			)}
		</div>
	);
}
