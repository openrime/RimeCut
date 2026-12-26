"use client";

import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import {
	Section,
	SectionContent,
	SectionHeader,
	SectionTitle,
} from "@/components/section";
import { ColorPickerContent } from "@/components/ui/color-picker";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import {
	BACKGROUND_BLUR_INTENSITY_PRESETS,
	DEFAULT_BACKGROUND_BLUR_INTENSITY,
} from "@/lib/background/blur";
import { DEFAULT_BACKGROUND_COLOR } from "@/lib/background/color";
import { patternCraftGradients } from "@/data/colors/pattern-craft";
import { colors } from "@/data/colors/solid";
import { syntaxUIGradients } from "@/data/colors/syntax-ui";
import { useEditor } from "@/hooks/use-editor";
import { effectPreviewService } from "@/services/renderer/effect-preview";
import { cn } from "@/utils/ui";
import { useT } from "@/lib/i18n";
import type { ProjectSettingsDraft } from "@/core/managers/project-manager";

const BLUR_PREVIEW_UNIFORM_DIMENSIONS = {
	width: 1920,
	height: 1080,
} as const;

const CUSTOM_COLOR_SWATCH_BACKGROUND =
	"conic-gradient(from 180deg at 50% 50%, #ff5e5e 0deg, #ffb35e 55deg, #fff26b 110deg, #6bff8f 165deg, #5ee7ff 220deg, #6f7cff 275deg, #d76bff 330deg, #ff5e9b 360deg)";

interface BackgroundColorOperation {
	readonly projectId: string;
	readonly session: object | null;
	readonly draft: ProjectSettingsDraft | null;
}

const BlurPreview = memo(
	({
		blur,
		isSelected,
		onSelect,
	}: {
		blur: { label: string; labelKey: string; value: number };
		isSelected: boolean;
		onSelect: () => void;
	}) => {
		const t = useT("editor.panels");
		const label = t(blur.labelKey);
		const canvasRef = useRef<HTMLCanvasElement>(null);

		useEffect(() => {
			const renderPreview = () => {
				if (!canvasRef.current) return;

				effectPreviewService.renderPreview({
					effectType: "blur",
					params: { intensity: blur.value },
					targetCanvas: canvasRef.current,
					uniformDimensions: BLUR_PREVIEW_UNIFORM_DIMENSIONS,
				});
			};

			renderPreview();
			return effectPreviewService.onPreviewImageReady({
				callback: renderPreview,
			});
		}, [blur.value]);

		return (
			<button
				className={cn(
					"border-foreground/15 hover:border-primary relative aspect-square size-20 cursor-pointer overflow-hidden rounded-sm border",
					isSelected && "border-primary border-2",
				)}
				onClick={onSelect}
				type="button"
				aria-label={t("assets.settings.background.blur_select", { label })}
			>
				<canvas
					ref={canvasRef}
					className="absolute inset-0 h-full w-full object-cover"
				/>
				<div className="absolute right-1 bottom-1 left-1 text-center">
					<span className="rounded bg-black/50 px-1 text-xs text-white">
						{label}
					</span>
				</div>
			</button>
		);
	},
);

BlurPreview.displayName = "BlurPreview";

const BackgroundPreviews = memo(
	({
		backgrounds,
		currentBackgroundColor,
		isColorBackground,
		onSelect,
		useBackgroundColor = false,
	}: {
		backgrounds: readonly string[];
		currentBackgroundColor: string;
		isColorBackground: boolean;
		onSelect: (bg: string) => void;
		useBackgroundColor?: boolean;
	}) => {
		const t = useT("editor.panels");
		return useMemo(
			() =>
				backgrounds.map((bg) => (
					<button
						key={bg}
						className={cn(
							"border-foreground/15 hover:border-primary aspect-square size-20 cursor-pointer rounded-sm border",
							isColorBackground &&
								bg.toLowerCase() === currentBackgroundColor.toLowerCase() &&
								"border-primary border-2",
						)}
						style={
							useBackgroundColor
								? { backgroundColor: bg }
								: {
										background: bg,
										backgroundSize: "cover",
										backgroundPosition: "center",
										backgroundRepeat: "no-repeat",
									}
						}
						onClick={() => onSelect(bg)}
						type="button"
						aria-label={t("assets.settings.background.select", {
							background: bg,
						})}
					/>
				)),
			[
				backgrounds,
				isColorBackground,
				currentBackgroundColor,
				onSelect,
				t,
				useBackgroundColor,
			],
		);
	},
);

BackgroundPreviews.displayName = "BackgroundPreviews";

function CustomColorPreview({
	currentBackgroundColor,
	isSelected,
	onPreview,
	onCommit,
	onInteractionStart,
	onCancel,
}: {
	currentBackgroundColor: string;
	isSelected: boolean;
	onPreview: (color: string, interactionToken?: unknown) => void;
	onCommit: (color: string, interactionToken?: unknown) => void;
	onInteractionStart: () => unknown;
	onCancel: () => void;
}) {
	const t = useT("editor.panels");
	const cancelTimerRef = useRef<number | null>(null);

	useEffect(() => {
		return () => {
			if (cancelTimerRef.current !== null) {
				window.clearTimeout(cancelTimerRef.current);
			}
		};
	}, []);

	return (
		<Popover
			onOpenChange={(open) => {
				if (cancelTimerRef.current !== null) {
					window.clearTimeout(cancelTimerRef.current);
					cancelTimerRef.current = null;
				}
				if (open) return;
				// A close caused by clicking outside also blurs a focused color
				// input, which commits. Let that commit run before discarding.
				cancelTimerRef.current = window.setTimeout(() => {
					cancelTimerRef.current = null;
					onCancel();
				}, 0);
			}}
		>
			<PopoverTrigger asChild>
				<button
					className={cn(
						"border-foreground/15 hover:border-primary relative aspect-square size-20 cursor-pointer overflow-hidden rounded-sm border",
						isSelected && "border-primary border-2",
					)}
					type="button"
					aria-label={t("assets.settings.background.custom_color")}
				>
					<span
						className="absolute inset-0"
						style={{ background: CUSTOM_COLOR_SWATCH_BACKGROUND }}
					/>
					<span
						className="absolute right-1 bottom-1 size-5 rounded-sm border border-white/70 shadow-sm"
						style={{ backgroundColor: currentBackgroundColor }}
					/>
				</button>
			</PopoverTrigger>
			<ColorPickerContent
				value={currentBackgroundColor.replace(/^#/, "").toUpperCase()}
				onInteractionStart={onInteractionStart}
				onChange={(color, interactionToken) =>
					onPreview(`#${color}`, interactionToken)
				}
				onChangeEnd={(color, interactionToken) =>
					onCommit(`#${color}`, interactionToken)
				}
			/>
		</Popover>
	);
}

const COLOR_SECTIONS = [
	{
		id: "colors",
		title: "Colors",
		backgrounds: colors,
		useBackgroundColor: true,
		showCustomPicker: true,
	},
	{
		id: "pattern-craft",
		title: "Pattern craft",
		backgrounds: patternCraftGradients,
		showCustomPicker: false,
	},
	{
		id: "syntax-ui",
		title: "Syntax UI",
		backgrounds: syntaxUIGradients,
		showCustomPicker: false,
	},
] as const;

export function BackgroundContent() {
	const t = useT("editor.panels");
	const editor = useEditor();
	const activeProject = useEditor((e) => e.project.getActive());
	const projectId = activeProject.metadata.id;
	const session = editor.getHeadlessSession();
	const colorOperationRef = useRef<BackgroundColorOperation | null>(null);
	const isOperationCurrent = useCallback(
		(operation: BackgroundColorOperation) =>
			editor.project.getActiveOrNull()?.metadata.id === operation.projectId &&
			editor.getHeadlessSession() === operation.session,
		[editor],
	);
	const clearBackgroundPreview = useCallback(() => {
		const operation = colorOperationRef.current;
		colorOperationRef.current = null;
		const draft = operation?.draft;
		if (draft && editor.project.getSettingsDraft() === draft) {
			editor.project.discardSettingsDraft();
		}
	}, [editor.project]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Project and Session identity changes must clear the previous owner's presentation draft.
	useEffect(
		() => clearBackgroundPreview,
		[clearBackgroundPreview, projectId, session],
	);

	const startColorOperation =
		useCallback((): BackgroundColorOperation | null => {
			const existing = colorOperationRef.current;
			if (existing) return existing;
			const active = editor.project.getActiveOrNull();
			if (!active) return null;
			let draft: ProjectSettingsDraft | null = null;
			try {
				editor.project.beginSettingsDraft();
				draft = editor.project.getSettingsDraft();
			} catch {
				// Another transaction owns the settings draft; never stage the
				// color preview into a foreign draft.
				draft = null;
			}
			const operation = {
				projectId: active.metadata.id,
				session: editor.getHeadlessSession(),
				draft,
			};
			colorOperationRef.current = operation;
			return operation;
		}, [editor]);

	const handleBlurSelect = useCallback(
		async (blurIntensity: number) => {
			clearBackgroundPreview();
			await editor.project.updateSettings({
				settings: { background: { type: "blur", blurIntensity } },
			});
		},
		[editor.project, clearBackgroundPreview],
	);

	const previewBackgroundColor = useCallback(
		async (color: string, interactionToken?: unknown) => {
			const operation = colorOperationRef.current;
			// The eyedropper resolves later; only the operation captured when
			// the interaction started may paint a preview.
			if (!operation) return;
			if (interactionToken !== undefined && interactionToken !== operation) {
				return;
			}
			if (!isOperationCurrent(operation) || !operation.draft) {
				clearBackgroundPreview();
				return;
			}
			await editor.project.updateSettings({
				settings: { background: { type: "color", color } },
				pushHistory: false,
			});
		},
		[editor.project, isOperationCurrent, clearBackgroundPreview],
	);

	const commitBackgroundColor = useCallback(
		async (color: string, interactionToken?: unknown) => {
			const operation = colorOperationRef.current;
			// No operation means the picker was closed/cancelled before the
			// result arrived; a stray completion must not commit anything.
			if (!operation) return;
			if (interactionToken !== undefined && interactionToken !== operation) {
				return;
			}
			colorOperationRef.current = null;
			const draft = operation.draft;
			if (
				!isOperationCurrent(operation) ||
				!draft ||
				editor.project.getSettingsDraft() !== draft
			) {
				if (draft && editor.project.getSettingsDraft() === draft) {
					editor.project.discardSettingsDraft();
				}
				return;
			}
			try {
				editor.project.stageSettingsDraft({
					...draft.after,
					background: { type: "color", color },
				});
				// One settle recorded in Session history and local undo/redo.
				await editor.project.commitSettingsDraft();
			} catch {
				// The Session/project changed while settling; the adapter
				// rejects stale work before any canonical publication.
			}
		},
		[editor.project, isOperationCurrent],
	);

	const isBlurBackground = activeProject.settings.background.type === "blur";
	const isColorBackground = activeProject.settings.background.type === "color";

	const currentBlurIntensity = isBlurBackground
		? (activeProject.settings.background as { blurIntensity: number })
				.blurIntensity
		: DEFAULT_BACKGROUND_BLUR_INTENSITY;

	const currentBackgroundColor = isColorBackground
		? (activeProject.settings.background as { color: string }).color
		: DEFAULT_BACKGROUND_COLOR;

	const hasPresetColorMatch = colors.some(
		(color) => color.toLowerCase() === currentBackgroundColor.toLowerCase(),
	);

	const handlePresetColorSelect = useCallback(
		(color: string) => {
			clearBackgroundPreview();
			void editor.project.updateSettings({
				settings: { background: { type: "color", color } },
				pushHistory: true,
			});
		},
		[editor.project, clearBackgroundPreview],
	);

	const blurPreviews = useMemo(
		() =>
			BACKGROUND_BLUR_INTENSITY_PRESETS.map((blur) => (
				<BlurPreview
					key={blur.value}
					blur={blur}
					isSelected={isBlurBackground && currentBlurIntensity === blur.value}
					onSelect={() => handleBlurSelect(blur.value)}
				/>
			)),
		[isBlurBackground, currentBlurIntensity, handleBlurSelect],
	);

	return (
		<div className="flex flex-col">
			<Section
				collapsible
				defaultOpen={true}
				sectionKey="background-blur"
				showTopBorder={false}
			>
				<SectionHeader>
					<SectionTitle>{t("assets.settings.background.blur")}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<div className="flex flex-wrap gap-2">{blurPreviews}</div>
				</SectionContent>
			</Section>
			{COLOR_SECTIONS.map((section) => (
				<Section
					key={section.id}
					collapsible
					defaultOpen={false}
					sectionKey={`settings:background-${section.id}`}
				>
					<SectionHeader>
						<SectionTitle>
							{t(`assets.settings.background.sections.${section.id}`)}
						</SectionTitle>
					</SectionHeader>
					<SectionContent>
						<div className="flex flex-wrap gap-2">
							{section.showCustomPicker ? (
								<CustomColorPreview
									key={`${projectId}:${session?.describe().sessionId ?? "unbound"}`}
									currentBackgroundColor={currentBackgroundColor}
									isSelected={isColorBackground && !hasPresetColorMatch}
									onPreview={previewBackgroundColor}
									onCommit={commitBackgroundColor}
									onInteractionStart={startColorOperation}
									onCancel={clearBackgroundPreview}
								/>
							) : null}
							<BackgroundPreviews
								backgrounds={section.backgrounds}
								currentBackgroundColor={currentBackgroundColor}
								isColorBackground={isColorBackground}
								onSelect={handlePresetColorSelect}
								useBackgroundColor={
									"useBackgroundColor" in section
										? section.useBackgroundColor
										: false
								}
							/>
						</div>
					</SectionContent>
				</Section>
			))}
		</div>
	);
}
