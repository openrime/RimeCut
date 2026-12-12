import type { ProjectProviderState } from "@rimecut/api";
import type { FrameRate } from "rimecut-wasm";
import type { MediaTime } from "@/lib/wasm";
import type { TScene, SceneTracks } from "@/lib/timeline/types";
import type { ToolCall } from "rimeagent";
import type { HostToolResultSummary } from "@/lib/ai/host-message-types";
import type { ExpertRole } from "@/lib/ai/roles/expert-roles";
import type { ProjectDocumentBundle } from "@rimecut/api/headless";

export type TBackground =
	| {
			type: "color";
			color: string;
	  }
	| {
			type: "blur";
			blurIntensity: number;
	  };

export interface TCanvasSize {
	width: number;
	height: number;
}

export interface TProjectMetadata {
	id: string;
	name: string;
	thumbnail?: string;
	duration: MediaTime;
	createdAt: Date;
	updatedAt: Date;
}

export interface TProjectSettings {
	fps: FrameRate;
	canvasSize: TCanvasSize;
	canvasSizeMode?: "preset" | "custom";
	lastCustomCanvasSize?: TCanvasSize | null;
	originalCanvasSize?: TCanvasSize | null;
	background: TBackground;
	/** Plugin-owned, data-only project extension fields. */
	extensions?: Readonly<Record<string, unknown>>;
}

export interface TTimelineViewState {
	zoomLevel: number;
	scrollLeft: number;
	playheadTime: MediaTime;
}

export interface TSerializedAgentMessage {
	id: string;
	role: "user" | "assistant" | "system" | "tool";
	content: string;
	toolCalls?: ToolCall[];
	toolCallId?: string;
	toolResults?: HostToolResultSummary[];
	commandCheckpoint?: number;
	createdAt: number;
}

export interface TAgentHistory {
	messages: TSerializedAgentMessage[];
	expertRole: ExpertRole;
}

export interface TCommandHistoryEntry {
	beforeTracks: SceneTracks;
	afterTracks: SceneTracks;
}

export interface TCommandHistory {
	entries: TCommandHistoryEntry[];
	redoEntries: TCommandHistoryEntry[];
}

export interface TProject {
	metadata: TProjectMetadata;
	scenes: TScene[];
	currentSceneId: string;
	settings: TProjectSettings;
	projectSchemaVersion?: 2;
	providers?: ProjectProviderState["providers"];
	providerConfig?: ProjectProviderState["providerConfig"];
	version: number;
	timelineViewState?: TTimelineViewState;
	agentHistory?: TAgentHistory;
	commandHistory?: TCommandHistory;
	headlessDocumentBundle?: ProjectDocumentBundle;
}

export type TProjectSortKey = "createdAt" | "updatedAt" | "name" | "duration";
export type TSortOrder = "asc" | "desc";
export type TProjectSortOption = `${TProjectSortKey}-${TSortOrder}`;
