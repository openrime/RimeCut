"use client";

import { Component, useState, type ReactNode } from "react";
import type { AgentMessage } from "rimeagent";
import { ReactMarkdownWrapper } from "@/components/ui/react-markdown-wrapper";
import { cn } from "@/utils/ui";
import { ChevronRight } from "lucide-react";

import { parseThinkingContent } from "./agent-thinking-content";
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
	message: AgentMessage;
	isStreaming?: boolean;
}

function ThinkingBlock({
	content,
	t,
}: {
	content: string;
	t: (key: string) => string;
}) {
	const [expanded, setExpanded] = useState(false);

	return (
		<button
			aria-label={
				expanded ? t("agent.chat.hide_thinking") : t("agent.chat.show_thinking")
			}
			type="button"
			onClick={() => setExpanded((v) => !v)}
			className="mb-1.5 flex w-full items-start gap-1 rounded-md bg-white/5 px-2 py-1 text-left text-[10px] text-muted-foreground hover:bg-white/10 transition-colors"
		>
			<ChevronRight
				className={cn(
					"mt-0.5 h-3 w-3 shrink-0 transition-transform",
					expanded && "rotate-90",
				)}
			/>
			{expanded ? (
				<span className="whitespace-pre-wrap select-text">{content}</span>
			) : (
				<span className="truncate">{t("agent.chat.thinking")}...</span>
			)}
		</button>
	);
}

export function AgentMessageBubble({
	message,
	isStreaming,
}: AgentMessageProps) {
	const t = useT("editor.panels");
	const isUser = message.role === "user";
	const { thinking, body } = isUser
		? { thinking: null, body: message.content }
		: parseThinkingContent(message.content, isStreaming);

	return (
		<div
			className={cn("flex w-full", isUser ? "justify-end" : "justify-start")}
		>
			<div
				className={cn(
					"max-w-[85%] rounded-lg px-3 py-2 text-sm",
					isUser ? "bg-primary/10" : "bg-muted",
				)}
			>
				{isUser ? (
					<p className="select-text whitespace-pre-wrap">{message.content}</p>
				) : (
					<div className="prose prose-xs dark:prose-invert max-w-none select-text text-xs [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
						{thinking && <ThinkingBlock content={thinking} t={t} />}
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
						) : isStreaming ? (
							<span className="ml-0.5 inline-block animate-pulse">▍</span>
						) : !thinking ? null : null}
					</div>
				)}
			</div>
		</div>
	);
}
