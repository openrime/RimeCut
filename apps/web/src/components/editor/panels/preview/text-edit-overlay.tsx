"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { bundledTextFontBytes } from "rimecut-wasm";
import { loadFontBytes } from "@/lib/fonts/google-fonts";
import { usePreviewViewport } from "@/components/editor/panels/preview/preview-viewport";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import type { TextElement } from "@/lib/timeline";
import { DEFAULTS } from "@/lib/timeline/defaults";
import { getElementLocalTime } from "@/lib/animation";
import { resolveTransformAtTime } from "@/lib/animation/values";
import { resolveTextLayout } from "@/lib/text/primitives";
import type {
	TextFontWeight,
	TextFontStyle,
	TextAlign,
	TextDecoration,
} from "@/lib/text/primitives";
import { buildTransformFromParams } from "@/lib/rendering";

export function TextEditOverlay({
	trackId,
	elementId,
	element,
	onCommit,
}: {
	trackId: string;
	elementId: string;
	element: TextElement;
	onCommit: () => void;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const viewport = usePreviewViewport();
	const divRef = useRef<HTMLDivElement>(null);
	const fontFamily = (element.params.fontFamily as string) ?? "Arial";
	const fontWeight = (element.params.fontWeight as string) ?? "normal";
	const fontStyle = (element.params.fontStyle as string) ?? "normal";
	const editFontFamily = `RimeCut edit ${useId()}`;
	const [editingContent, setEditingContent] = useState(
		(element.params.content as string) ?? "",
	);
	const [fontReady, setFontReady] = useState(false);
	const activeFont = useRef<{ bytes: Uint8Array; face: FontFace } | null>(null);
	const bundledBytes = useRef<Uint8Array | null>(null);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			let bytes = bundledBytes.current;
			const loaded = await loadFontBytes({
				family: fontFamily,
				weight:
					fontWeight === "bold" ? 700 : Number.parseInt(fontWeight, 10) || 400,
				style: /^(italic|oblique)/i.test(fontStyle) ? "italic" : "normal",
				text: editingContent,
			});
			if (cancelled) return;
			if (activeFont.current?.bytes === loaded.bytes) return;
			bytes =
				loaded.bytes.byteLength > 0 ? loaded.bytes : bundledTextFontBytes();
			const source =
				bytes.buffer instanceof ArrayBuffer
					? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
					: Uint8Array.from(bytes);
			// The face already has the renderer-selected variant. Synthetic CSS
			// bold/italic must not alter the transparent caret layout's advances.
			const face = await new FontFace(editFontFamily, source).load();
			if (cancelled) return;
			document.fonts.add(face);
			if (activeFont.current) document.fonts.delete(activeFont.current.face);
			activeFont.current = { bytes, face };
			setFontReady(true);
		})().catch((error) => {
			if (!cancelled)
				console.error("Text editing font could not be loaded:", error);
		});
		return () => {
			cancelled = true;
		};
	}, [fontFamily, fontWeight, fontStyle, editingContent, editFontFamily]);

	useEffect(
		() => () => {
			if (activeFont.current) document.fonts.delete(activeFont.current.face);
			activeFont.current = null;
		},
		[],
	);

	useEffect(() => {
		if (!fontReady) return;
		const div = divRef.current;
		if (!div) return;
		div.focus();
		const range = document.createRange();
		range.selectNodeContents(div);
		const selection = window.getSelection();
		selection?.removeAllRanges();
		selection?.addRange(range);
	}, [fontReady]);

	// The editable subtree is imperative (browser caret edits mutate DOM text
	// nodes React never tracks); React-rendered children here would conflict.
	useEffect(() => {
		if (!fontReady) return;
		const div = divRef.current;
		if (!div) return;
		div.textContent = editingContent;
	}, [fontReady, editingContent]);

	const handleInput = useCallback(() => {
		const div = divRef.current;
		if (!div) return;
		const text = div.innerText;
		setEditingContent(text);
		editor.timeline.previewElements({
			updates: [
				{
					trackId,
					elementId,
					updates: { params: { ...element.params, content: text } },
				},
			],
		});
	}, [editor.timeline, trackId, elementId, element.params]);

	const handleKeyDown = useCallback(
		({ event }: { event: React.KeyboardEvent }) => {
			const { key } = event;
			if (key === "Escape") {
				event.preventDefault();
				onCommit();
				return;
			}
		},
		[onCommit],
	);

	const canvasSize = editor.project.getActive().settings.canvasSize;

	if (!canvasSize) return null;

	const currentTime = editor.playback.getCurrentTime();
	const localTime = getElementLocalTime({
		timelineTime: currentTime,
		elementStartTime: element.startTime,
		elementDuration: element.duration,
	});
	const transform = resolveTransformAtTime({
		baseTransform: buildTransformFromParams({ params: element.params }),
		animations: element.animations,
		localTime,
	});

	const { x: posX, y: posY } = viewport.positionToOverlay({
		positionX: transform.position.x,
		positionY: transform.position.y,
	});

	const { x: displayScaleX, y: displayScaleY } = viewport.getDisplayScale();
	const p = element.params;
	const resolvedTextLayout = resolveTextLayout({
		text: {
			content: (p.content as string) ?? "",
			fontSize: (p.fontSize as number) ?? 15,
			fontFamily: (p.fontFamily as string) ?? "Arial",
			fontWeight: ((p.fontWeight as string) ?? "normal") as TextFontWeight,
			fontStyle: ((p.fontStyle as string) ?? "normal") as TextFontStyle,
			textAlign: ((p.textAlign as string) ?? "center") as TextAlign,
			textDecoration: ((p.textDecoration as string) ??
				"none") as TextDecoration,
			letterSpacing: (p.letterSpacing as number) ?? 0,
			lineHeight: (p.lineHeight as number) ?? DEFAULTS.text.lineHeight,
		},
		canvasHeight: canvasSize.height,
	});

	const canvasLetterSpacing = (p.letterSpacing as number) ?? 0;
	const lineHeightPx = resolvedTextLayout.lineHeightPx;

	const bgEnabled = p["background.enabled"] === true;
	const bgColor = (p["background.color"] as string) ?? "#000000";
	const shouldShowBackground =
		bgEnabled && bgColor && bgColor !== "transparent";
	const fontSizeRatio = resolvedTextLayout.fontSizeRatio;
	const canvasPaddingX = shouldShowBackground
		? ((p["background.paddingX"] as number) ??
				DEFAULTS.text.background.paddingX) * fontSizeRatio
		: 0;
	const canvasPaddingY = shouldShowBackground
		? ((p["background.paddingY"] as number) ??
				DEFAULTS.text.background.paddingY) * fontSizeRatio
		: 0;

	return (
		<div
			className="absolute"
			style={{
				left: posX,
				top: posY,
				transform: `translate(-50%, -50%) scale(${transform.scaleX * displayScaleX}, ${transform.scaleY * displayScaleY}) rotate(${transform.rotate}deg)`,
				transformOrigin: "center center",
			}}
		>
			{/* biome-ignore lint/a11y/useSemanticElements: contenteditable required for multiline, IME, paste */}
			<div
				ref={divRef}
				contentEditable={fontReady}
				aria-busy={!fontReady}
				tabIndex={0}
				role="textbox"
				aria-label={t("preview.edit_text")}
				className="cursor-text select-text outline-none whitespace-pre"
				style={{
					fontSize: resolvedTextLayout.scaledFontSize,
					fontFamily: `"${editFontFamily}"`,
					fontWeight: "normal",
					fontStyle: "normal",
					fontSynthesis: "none",
					fontKerning: "normal",
					fontVariantLigatures:
						canvasLetterSpacing !== 0 ||
						(element.textAnimation?.entrance?.unit ??
							element.textAnimation?.exit?.unit) === "character"
							? "none"
							: "normal",
					textAlign: (p.textAlign as CanvasTextAlign) ?? "center",
					letterSpacing: `${canvasLetterSpacing}px`,
					lineHeight: `${lineHeightPx}px`,
					color: "transparent",
					caretColor: (p.color as string) ?? "#ffffff",
					backgroundColor: shouldShowBackground ? bgColor : "transparent",
					minHeight: lineHeightPx,
					textDecoration: (p.textDecoration as string) ?? "none",
					padding: shouldShowBackground
						? `${canvasPaddingY}px ${canvasPaddingX}px`
						: 0,
					minWidth: 1,
				}}
				onInput={handleInput}
				onBlur={onCommit}
				onKeyDown={(event) => handleKeyDown({ event })}
			/>
		</div>
	);
}
