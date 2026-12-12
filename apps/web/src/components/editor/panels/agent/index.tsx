"use client";

import { useState } from "react";
import { AgentHeader } from "./agent-header";
import { AgentChat } from "./agent-chat";
import { AgentInput } from "./agent-input";
import { AgentSettings } from "./agent-settings";

export function AgentPanel() {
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
