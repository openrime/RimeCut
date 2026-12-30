"use client";

import { Component, useState, type ReactNode } from "react";
import type { HostAgentMessage } from "@/lib/ai/host-message-types";
import { ReactMarkdownWrapper } from "@/components/ui/react-markdown-wrapper";
import { cn } from "@/utils/ui";
import { AlertCircle, ChevronRight, Loader2 } from "lucide-react";

import { parseThinkingContent } from "./agent-thinking-content";
import { extractThinkingPreview } from "./agent-turn-view";
import { useT } from "@/lib/i18n";

class MarkdownErrorBoundary extends Component<
	{ children: ReactNode; fallback: string; isStreaming?: boolean },
	{ error: boolean }
> {
	state = { error: false };
	static getDerivedStateFromError() {
		return { error: true };
	}
	componentDidUpdate(prev: { isStreaming?: boolean }) {
		if (this.state.error && prev.isStreaming && !this.props.isStreaming) {
			this.setState({ error: false });
		}
	}
	render() {
		if (this.state.error)
			return <p className="whitespace-pre-wrap">{this.props.fallback}</p>;
		return this.props.children;
	}
}

interface AgentMessageProps {
	message: HostAgentMessage;
	isStreaming?: boolean;
}

function ThinkingBlock({
	content,
	isThinkingActive,
	t,
}: {
	content: string;
	isThinkingActive: boolean;
	t: (key: string) => string;
}) {
	const [expanded, setExpanded] = useState(false);
	const preview = isThinkingActive ? extractThinkingPreview(content) : "";
	const headerLabel = isThinkingActive
		? `${t("agent.chat.thinking")}…`
		: t("agent.chat.thought_process");

	return (
		<div className="mb-1.5 flex flex-col gap-1">
			<button
				aria-expanded={expanded}
				aria-label={
					expanded
						? t("agent.chat.hide_thinking")
						: t("agent.chat.show_thinking")
				}
				type="button"
				onClick={() => setExpanded((v) => !v)}
				className="flex w-full items-center gap-1.5 rounded-md bg-foreground/5 px-2 py-1 text-left text-[11px] text-muted-foreground hover:bg-foreground/10 hover:text-foreground transition-colors"
			>
				{isThinkingActive ? (
					<Loader2 className="h-3 w-3 shrink-0 animate-spin text-primary" />
				) : (
					<ChevronRight
						className={cn(
							"h-3 w-3 shrink-0 transition-transform",
							expanded && "rotate-90",
						)}
					/>
				)}
				<span className="shrink-0 font-medium">{headerLabel}</span>
				{!expanded && preview && (
					<span className="truncate text-[10px] text-muted-foreground/80">
						{preview}
					</span>
				)}
			</button>
			{expanded && content && (
				<div className="rounded-md border-l-2 border-border bg-foreground/[0.03] px-2.5 py-1.5 text-[11px] leading-relaxed text-muted-foreground select-text">
					<MarkdownErrorBoundary
						fallback={content}
						isStreaming={isThinkingActive}
					>
						<ReactMarkdownWrapper>{content}</ReactMarkdownWrapper>
					</MarkdownErrorBoundary>
				</div>
			)}
		</div>
	);
}

export function AgentMessageBubble({
	message,
	isStreaming,
}: AgentMessageProps) {
	const t = useT("editor.panels");
	const isUser = message.role === "user";
	const isError =
		!isUser &&
		(Boolean(message.isError) || message.content.startsWith("Error: "));

	const { thinking, body } =
		isUser || isError
			? { thinking: null, body: message.content }
			: parseThinkingContent(message.content, isStreaming);

	const showThinkingBlock =
		thinking !== null && (thinking.length > 0 || Boolean(isStreaming));
	const isThinkingActive = Boolean(isStreaming && thinking !== null && !body);

	if (!isUser && !isError && !showThinkingBlock && !body && !isStreaming) {
		return null;
	}

	return (
		<div
			className={cn("flex w-full", isUser ? "justify-end" : "justify-start")}
		>
			<div
				role={isError ? "alert" : undefined}
				className={cn(
					"max-w-[88%] rounded-lg px-3 py-2 text-sm",
					isUser
						? "bg-primary/10 text-foreground"
						: isError
							? "border border-destructive/40 bg-destructive/10 text-destructive"
							: "bg-muted text-foreground",
				)}
			>
				{isUser ? (
					<p className="select-text whitespace-pre-wrap text-xs leading-relaxed">
						{message.content}
					</p>
				) : isError ? (
					<div className="flex items-start gap-2 text-xs leading-relaxed select-text">
						<AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
						<p className="whitespace-pre-wrap break-words">{message.content}</p>
					</div>
				) : (
					<div className="prose prose-xs dark:prose-invert max-w-none select-text text-xs [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
						{showThinkingBlock && (
							<ThinkingBlock
								content={thinking ?? ""}
								isThinkingActive={isThinkingActive}
								t={t}
							/>
						)}
						{body ? (
							<>
								<MarkdownErrorBoundary
									fallback={body}
									isStreaming={isStreaming}
								>
									<ReactMarkdownWrapper>{body}</ReactMarkdownWrapper>
								</MarkdownErrorBoundary>
								{isStreaming && (
									<span className="ml-0.5 inline-block animate-pulse">▍</span>
								)}
							</>
						) : isStreaming && !showThinkingBlock ? (
							<span className="ml-0.5 inline-block animate-pulse">▍</span>
						) : null}
					</div>
				)}
			</div>
		</div>
	);
}
