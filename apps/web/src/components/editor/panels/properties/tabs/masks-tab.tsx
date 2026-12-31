"use client";

import type { MaskableElement } from "@/lib/timeline";
import type { Mask, MaskType, TextMask } from "@/lib/masks/types";
import type {
	NumberParamDefinition,
	SelectParamDefinition,
} from "@/lib/params";
import type { MediaTime } from "@/lib/wasm";
import {
	buildMaskParamPath,
	getMaskNumberParamDefinition,
	getMaskPointParams,
	parseMaskPointParamKey,
	readMaskNumberParam,
	writeMaskNumberParam,
	resolveMasksAtTime,
} from "@/lib/animation/mask-param-channel";
import {
	appendMask,
	masksRegistry,
	buildDefaultMaskInstance,
} from "@/lib/masks";
import {
	getMaskableElementKey,
	resolveActiveMaskId,
	useActiveMaskStore,
} from "@/stores/active-mask-store";
import { useEditor } from "@/hooks/use-editor";
import { useElementPreview } from "@/hooks/use-element-preview";
import { getVisibleElementsWithBounds } from "@/lib/preview/element-bounds";
import { HugeiconsIcon } from "@hugeicons/react";
import { Delete02Icon, PlusSignIcon } from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ColorPicker } from "@/components/ui/color-picker";
import { FontPicker } from "@/components/ui/font-picker";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
	Section,
	SectionContent,
	SectionField,
	SectionFields,
	SectionHeader,
	SectionTitle,
} from "@/components/section";
import { usePropertyDraft } from "../hooks/use-property-draft";
import { useElementPlayhead } from "../hooks/use-element-playhead";
import { useKeyframedParamProperty } from "../hooks/use-keyframed-param-property";
import { PropertyParamField } from "../components/property-param-field";
import { OcMirrorIcon } from "@/components/icons";
import { cn } from "@/utils/ui";
import { useT } from "@/lib/i18n";
import { usePixelMaskSelection } from "@/lib/pixelmask/selection";
import {
	generatePixelMask,
	getPixelMaskProfile,
	warmupPixelMaskGenerator,
} from "@/lib/pixelmask/generator";
import {
	createPixelMaskAsset,
	createPixelMaskSnapshotFromBlob,
	discardPixelMaskResource,
} from "@/lib/pixelmask/assets";
import { generateUUID } from "@/utils/id";

type MasksTabProps = {
	element: MaskableElement;
	trackId: string;
};

type MaskAnimationContext = {
	element: MaskableElement;
	localTime: MediaTime;
	isPlayheadWithinElementRange: boolean;
};

type MaskItemProps = {
	trackId: string;
	elementId: string;
	mask: Mask;
	animationContext: MaskAnimationContext;
	previewParam: (key: string) => (value: number | string | boolean) => void;
	onCommit: () => void;
};

type PreviewParamHandler = (
	key: string,
) => (value: number | string | boolean) => void;

type RegisteredMaskDefinition = ReturnType<(typeof masksRegistry)["get"]>;

function isTextMask(mask: Mask): mask is TextMask {
	return mask.type === "text";
}

export function MasksTab({ element, trackId }: MasksTabProps) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const projectId = useEditor((e) => e.project.getActive().metadata.id);
	const selection = usePixelMaskSelection();
	const [capturing, setCapturing] = useState(false);
	const [captureError, setCaptureError] = useState<string | null>(null);
	const captureGeneration = useRef(0);
	const generationAbort = useRef<AbortController | null>(null);
	const { renderElement, previewUpdates, commit } =
		useElementPreview<MaskableElement>({
			trackId,
			elementId: element.id,
			fallback: element,
		});
	const maskDefs = masksRegistry.getAll();
	const tracks = useEditor(
		(e) => e.timeline.getPreviewTracks() ?? e.scenes.getActiveScene().tracks,
	);
	const currentTime = useEditor((e) => e.playback.getCurrentTime());
	const mediaAssets = useEditor((e) => e.media.getAssets());
	const canvasSize = useEditor(
		(e) => e.project.getActive().settings.canvasSize,
	);
	const { localTime, isPlayheadWithinElementRange } = useElementPlayhead({
		startTime: renderElement.startTime,
		duration: renderElement.duration,
	});
	const masks = element.masks ?? [];
	const renderMasks =
		resolveMasksAtTime({
			masks: renderElement.masks,
			animations: renderElement.animations,
			localTime,
		}) ?? masks;
	const elementMaskKey = getMaskableElementKey({
		projectId,
		trackId,
		elementId: element.id,
	});
	const storedActiveMaskId = useActiveMaskStore(
		(state) => state.activeMaskByElement[elementMaskKey],
	);
	const selectedMaskPoints = useEditor((e) =>
		e.selection.getSelectedMaskPointSelection(),
	);
	const selectedPointMaskId =
		selectedMaskPoints?.trackId === trackId &&
		selectedMaskPoints.elementId === element.id
			? selectedMaskPoints.maskId
			: null;
	const activeMaskId = resolveActiveMaskId({
		maskIds: masks.map((mask) => mask.id),
		storedMaskId: storedActiveMaskId,
		selectedPointMaskId,
	});
	const activeMask = masks.find((mask) => mask.id === activeMaskId) ?? masks[0];
	const setActiveMask = useActiveMaskStore((state) => state.setActiveMask);
	const activateMask = (maskId: string) => {
		const points = editor.selection.getSelectedMaskPointSelection();
		if (
			editor.project.getActiveOrNull()?.metadata.id === projectId &&
			points?.trackId === trackId &&
			points.elementId === element.id &&
			points.maskId !== maskId
		)
			editor.selection.clearMaskPointSelection();
		setActiveMask({ projectId, trackId, elementId: element.id, maskId });
	};
	const hoveredMaskRef = useRef<Mask | null>(null);
	const hoveredPatchRef = useRef<object | null>(null);
	const cancelHoverPreview = useCallback(() => {
		const mask = hoveredMaskRef.current;
		hoveredMaskRef.current = null;
		if (!mask) return;
		const ownedPatch = hoveredPatchRef.current;
		hoveredPatchRef.current = null;
		const patch = editor.timeline
			.getPreviewElementPatches()
			.find(
				(item) => item.trackId === trackId && item.elementId === element.id,
			);
		// An animated gesture can retain the palette's masks array; own the entry, not its contents.
		if (patch === ownedPatch) {
			editor.timeline.discardMaskPreview({
				trackId,
				elementId: element.id,
				maskId: mask.id,
			});
		}
	}, [editor, element.id, trackId]);
	useEffect(() => cancelHoverPreview, [cancelHoverPreview]);
	const elementBounds = useMemo(() => {
		const clampedTime = Math.min(
			Math.max(currentTime, element.startTime),
			element.startTime + element.duration - 1,
		);

		return (
			getVisibleElementsWithBounds({
				tracks,
				currentTime: clampedTime,
				canvasSize,
				mediaAssets,
			}).find(
				(item) => item.trackId === trackId && item.elementId === element.id,
			)?.bounds ?? null
		);
	}, [
		canvasSize,
		currentTime,
		element.duration,
		element.id,
		element.startTime,
		mediaAssets,
		trackId,
		tracks,
	]);
	useEffect(
		() => () => {
			captureGeneration.current++;
			generationAbort.current?.abort();
			// The warm Worker intentionally survives element switches; the
			// generator disposes itself after sustained idle.
			if (usePixelMaskSelection.getState().session?.elementId === element.id)
				usePixelMaskSelection.getState().cancel();
		},
		[element.id],
	);
	useEffect(() => {
		const session = selection.session;
		if (!session) generationAbort.current?.abort();
		if (
			session &&
			(session.elementId !== element.id ||
				session.time !== currentTime ||
				editor.playback.getIsPlaying())
		) {
			generationAbort.current?.abort();
			selection.cancel();
		}
	}, [currentTime, editor, element.id, selection.session, selection.cancel]);

	const startPixelMask = async () => {
		const bounds = elementBounds;
		if (!bounds || !isPlayheadWithinElementRange) return;
		warmupPixelMaskGenerator();
		editor.playback.pause();
		const generation = ++captureGeneration.current;
		setCapturing(true);
		setCaptureError(null);
		try {
			await new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			);
			if (generation !== captureGeneration.current) return;
			const capture = await editor.renderer.capturePreviewFrame();
			if (generation !== captureGeneration.current) return;
			if (!capture.success) throw new Error(capture.error);
			selection.start({
				id: generateUUID(),
				elementId: element.id,
				trackId,
				canvas: capture.canvas,
				time: capture.time,
				revision: capture.revision,
				bounds,
			});
		} catch (error) {
			if (generation === captureGeneration.current)
				setCaptureError(
					error instanceof Error && error.message
						? error.message
						: t("properties.masks.errors.capture_failed"),
				);
		} finally {
			if (generation === captureGeneration.current) setCapturing(false);
		}
	};
	const cancelPixelMask = () => {
		if (usePixelMaskSelection.getState().status === "committing") return;
		generationAbort.current?.abort();
		selection.cancel();
	};
	const generateSelectedPixelMask = async () => {
		const { session, prompt } = usePixelMaskSelection.getState();
		if (!session || !prompt) return;
		generationAbort.current?.abort();
		const controller = new AbortController();
		generationAbort.current = controller;
		const projectId = editor.project.getActive().metadata.id;
		const resources: string[] = [];
		let published = false;
		const assertCurrent = () => {
			if (
				controller.signal.aborted ||
				usePixelMaskSelection.getState().session?.id !== session.id
			)
				throw new DOMException(
					"Pixel mask generation was cancelled",
					"AbortError",
				);
			if (
				editor.project.getActive().metadata.id !== projectId ||
				editor.playback.getCurrentTime() !== session.time ||
				editor.renderer.contentRevision !== session.revision
			)
				throw new Error(t("properties.masks.errors.preview_changed"));
		};
		selection.setGenerating();
		try {
			const rawImage = session.canvas
				.getContext("2d", { willReadFrequently: true })
				?.getImageData(0, 0, session.canvas.width, session.canvas.height);
			if (!rawImage)
				throw new Error(t("properties.masks.errors.read_frame_failed"));
			const result = await generatePixelMask(
				rawImage,
				prompt.kind === "box"
					? { kind: "box", box: [prompt.x0, prompt.y0, prompt.x1, prompt.y1] }
					: {
							kind: "points",
							points: [{ x: prompt.x, y: prompt.y, label: 1 }],
						},
				{
					signal: controller.signal,
					cacheKey: session.id,
					elementBounds: session.bounds,
					canvasSize: {
						width: session.canvas.width,
						height: session.canvas.height,
					},
				},
			);
			assertCurrent();
			const profile = getPixelMaskProfile();
			const snapshotBlob = result.snapshotBlob;
			const snapshotId =
				snapshotBlob !== undefined
					? await createPixelMaskSnapshotFromBlob(
							snapshotBlob,
							session.canvas.width,
							session.canvas.height,
						)
					: null;
			if (snapshotId) resources.push(snapshotId);
			assertCurrent();
			const local = {
				width: result.width,
				height: result.height,
				data: result.data,
			};
			const generation = {
				providerId: "org.rimecut.rimeflow-webonnx-base",
				methodId: profile.generatorId,
				modelId: profile.generatorId,
				version: profile.generatorVersion,
				prompt: JSON.stringify(prompt),
				profile: { id: profile.id, version: profile.generatorVersion },
				snapshot: {
					...(snapshotId !== null && { assetId: snapshotId }),
					sourceTime: session.time,
					width: session.canvas.width,
					height: session.canvas.height,
				},
				mapping: {
					sourceWidth: session.canvas.width,
					sourceHeight: session.canvas.height,
					targetWidth: local.width,
					targetHeight: local.height,
					offsetX: session.bounds.cx,
					offsetY: session.bounds.cy,
					scaleX: session.bounds.width,
					scaleY: session.bounds.height,
					rotation: session.bounds.rotation,
				},
			};
			const matteId = await createPixelMaskAsset({
				width: local.width,
				height: local.height,
				data: local.data,
				generation,
			});
			resources.push(matteId);
			assertCurrent();
			const currentTracks = editor.scenes.getActiveScene().tracks;
			const currentTrack = [currentTracks.main, ...currentTracks.overlay].find(
				(track) => track.id === session.trackId,
			);
			const currentElement = currentTrack?.elements.find(
				(item) => item.id === session.elementId,
			) as MaskableElement | undefined;
			if (!currentElement)
				throw new Error(t("properties.masks.errors.element_removed"));
			const mask: Mask = {
				id: generateUUID(),
				type: "pixelmask",
				params: {
					matteId,
					generation,
					feather: 0,
					inverted: false,
					strokeColor: "#ffffff",
					strokeWidth: 0,
					strokeAlign: "center",
				},
			};
			selection.setCommitting();
			await editor.timeline.updateElements({
				updates: [
					{
						trackId: session.trackId,
						elementId: session.elementId,
						patch: {
							masks: appendMask(currentElement.masks, mask),
						} as Partial<MaskableElement>,
					},
				],
			});
			activateMask(mask.id);
			published = true;
			selection.finish();
		} catch (error) {
			if (usePixelMaskSelection.getState().session?.id === session.id) {
				if (controller.signal.aborted) selection.finish();
				else
					selection.setError(
						error instanceof Error && error.message
							? error.message
							: t("properties.masks.errors.generation_failed"),
					);
			}
		} finally {
			if (!published) {
				await Promise.all(
					resources.map((id) =>
						discardPixelMaskResource(projectId, id).catch((error) =>
							console.error(
								"Unable to discard unpublished pixel mask resource",
								error,
							),
						),
					),
				);
			}
		}
	};

	const buildMask = (maskType: MaskType) =>
		buildDefaultMaskInstance({
			maskType,
			elementSize: elementBounds
				? { width: elementBounds.width, height: elementBounds.height }
				: undefined,
		});
	const previewMask = (maskType: MaskType) => {
		const mask = buildMask(maskType);
		hoveredMaskRef.current = mask;
		previewUpdates({ masks: appendMask(masks, mask) });
		hoveredPatchRef.current =
			editor.timeline
				.getPreviewElementPatches()
				.find(
					(item) => item.trackId === trackId && item.elementId === element.id,
				) ?? null;
	};

	const commitMask = ({ maskType }: { maskType: MaskType }) => {
		const mask =
			hoveredMaskRef.current?.type === maskType
				? hoveredMaskRef.current
				: buildMask(maskType);
		cancelHoverPreview();
		void editor.timeline
			.updateElements({
				updates: [
					{
						trackId,
						elementId: element.id,
						patch: {
							masks: appendMask(masks, mask),
						} as Partial<MaskableElement>,
					},
				],
			})
			.then(() => {
				activateMask(mask.id);
			})
			.catch((error) => console.error("Timeline mutation failed:", error));
	};

	const previewMaskParam =
		({ maskId, key }: { maskId: string; key: string }) =>
		(value: number | string | boolean) => {
			editor.timeline.previewMaskParams({
				trackId,
				elementId: element.id,
				maskId,
				params: { [key]: value },
				localTime,
			});
		};

	return (
		<div className="flex flex-col h-full">
			<div className="border-b px-3.5 h-11 shrink-0 flex items-center gap-2">
				<SectionTitle>{t("properties.masks.title")}</SectionTitle>
			</div>

			<div
				id="mask-type-picker"
				className="grid grid-cols-4 gap-2 px-3.5 py-3 border-b shrink-0"
			>
				{maskDefs
					.filter((definition) => definition.type !== "pixelmask")
					.map((definition) => {
						const button = (
							<Button
								key={definition.type}
								variant="outline"
								className="flex flex-col h-auto py-2 gap-1"
								onPointerEnter={() => previewMask(definition.type)}
								onPointerLeave={cancelHoverPreview}
								onPointerCancel={cancelHoverPreview}
								onClick={() => commitMask({ maskType: definition.type })}
							>
								<HugeiconsIcon {...definition.icon} />
								<span className="text-[10px] capitalize">
									{t(`properties.masks.types.${definition.type}`)}
								</span>
							</Button>
						);
						return button;
					})}
				<Button
					variant="outline"
					className="flex flex-col h-auto py-2 gap-1"
					disabled={
						capturing || !!selection.session || !isPlayheadWithinElementRange
					}
					onClick={() => void startPixelMask()}
				>
					<HugeiconsIcon {...masksRegistry.get("pixelmask").icon} />
					<span className="text-[10px]">
						{t("properties.masks.types.pixelmask")}
					</span>
				</Button>
			</div>
			{capturing && (
				<p className="px-3.5 py-2 text-xs">
					{t("properties.masks.pixelmask_capture")}
				</p>
			)}
			{captureError && (
				<p role="alert" className="px-3.5 py-2 text-xs text-destructive">
					{captureError}
				</p>
			)}
			{selection.session?.elementId === element.id && (
				<div className="space-y-2 border-b px-3.5 py-3">
					<p className="text-xs">
						{t(
							selection.status !== "selecting"
								? "properties.masks.pixelmask_generating"
								: "properties.masks.pixelmask_select",
						)}
					</p>
					<p className="text-xs text-muted-foreground">
						{t("properties.masks.pixelmask_hint")}
					</p>
					<div className="flex flex-wrap gap-2">
						<Button
							size="sm"
							variant={selection.mode === "box" ? "default" : "outline"}
							disabled={selection.status !== "selecting"}
							onClick={() => selection.setMode("box")}
						>
							{t("properties.masks.pixelmask_box")}
						</Button>
						<Button
							size="sm"
							variant={selection.mode === "point" ? "default" : "outline"}
							disabled={selection.status !== "selecting"}
							onClick={() => selection.setMode("point")}
						>
							{t("properties.masks.pixelmask_point")}
						</Button>
						<Button
							size="sm"
							disabled={!selection.prompt || selection.status !== "selecting"}
							onClick={() => void generateSelectedPixelMask()}
						>
							{t("properties.masks.pixelmask_generate")}
						</Button>
						<Button
							size="sm"
							variant="outline"
							disabled={selection.status === "committing"}
							onClick={cancelPixelMask}
						>
							{t("properties.masks.pixelmask_cancel")}
						</Button>
					</div>
					{selection.error && (
						<p role="alert" className="text-xs text-destructive">
							{selection.error}
						</p>
					)}
				</div>
			)}

			<div className="border-t px-3.5 py-3">
				<div className="mb-3 flex items-center gap-1.5 overflow-x-auto">
					{masks.map((mask, index) => (
						<Button
							key={mask.id}
							size="sm"
							variant={activeMask?.id === mask.id ? "secondary" : "ghost"}
							aria-pressed={activeMask?.id === mask.id}
							className="h-8 shrink-0"
							onClick={() => activateMask(mask.id)}
						>
							{t("properties.masks.group_item", {
								index: index + 1,
								name: t(`properties.masks.types.${mask.type}`),
							})}
						</Button>
					))}
					<Button
						size="icon"
						variant="ghost"
						className="size-8 shrink-0"
						aria-label={t("properties.masks.add")}
						onClick={() =>
							document
								.getElementById("mask-type-picker")
								?.scrollIntoView({ behavior: "smooth", block: "nearest" })
						}
					>
						<HugeiconsIcon icon={PlusSignIcon} />
					</Button>
				</div>
				{activeMask && (
					<MaskItem
						key={activeMask.id}
						trackId={trackId}
						elementId={element.id}
						mask={
							renderMasks.find((item) => item.id === activeMask.id) ??
							activeMask
						}
						animationContext={{
							element: renderElement,
							localTime,
							isPlayheadWithinElementRange,
						}}
						previewParam={(paramKey) =>
							previewMaskParam({ maskId: activeMask.id, key: paramKey })
						}
						onCommit={commit}
					/>
				)}
			</div>
		</div>
	);
}

function MaskItem({
	trackId,
	elementId,
	mask,
	animationContext,
	previewParam,
	onCommit,
}: MaskItemProps) {
	const editor = useEditor();
	const t = useT("editor.panels");
	const name = t(`properties.masks.types.${mask.type}`);
	const definition = masksRegistry.get(mask.type);

	return (
		<Section
			collapsible
			sectionKey={`mask-item:${mask.id}`}
			showTopBorder={false}
		>
			<SectionHeader
				trailing={
					<div className="flex items-center gap-1">
						<Button
							variant="ghost"
							size="icon"
							aria-label={t("properties.masks.toggle_inversion", { name })}
							onClick={() =>
								void editor.timeline
									.toggleMaskInverted({
										trackId,
										elementId,
										maskId: mask.id,
									})
									.catch((error) =>
										console.error("Timeline mutation failed:", error),
									)
							}
						>
							<OcMirrorIcon
								className={cn(mask.params.inverted && "-scale-x-100")}
							/>
						</Button>
						<Button
							variant="ghost"
							size="icon"
							aria-label={t("properties.masks.remove", { name })}
							onClick={() =>
								void editor.timeline
									.removeMask({
										trackId,
										elementId,
										maskId: mask.id,
									})
									.catch((error) =>
										console.error("Timeline mutation failed:", error),
									)
							}
						>
							<HugeiconsIcon icon={Delete02Icon} />
						</Button>
					</div>
				}
			>
				<div className="flex items-center gap-2">
					<HugeiconsIcon {...definition.icon} size={14} />
					<SectionTitle className="capitalize font-normal">{name}</SectionTitle>
				</div>
			</SectionHeader>
			<SectionContent>
				<MaskParamsFields
					mask={mask}
					definition={definition}
					trackId={trackId}
					animationContext={animationContext}
					previewParam={previewParam}
					onCommit={onCommit}
				/>
			</SectionContent>
		</Section>
	);
}

function MaskParamsFields({
	mask,
	definition,
	trackId,
	animationContext,
	previewParam,
	onCommit,
}: {
	mask: Mask;
	definition: RegisteredMaskDefinition;
	trackId: string;
	animationContext: MaskAnimationContext;
	previewParam: PreviewParamHandler;
	onCommit: () => void;
}) {
	const t = useT("editor.params");
	const editor = useEditor();
	const selectedPoints = useEditor((e) =>
		e.selection.getSelectedMaskPointSelection(),
	);
	const selectedPointId =
		selectedPoints?.maskId === mask.id &&
		selectedPoints.elementId === animationContext.element.id
			? selectedPoints.pointIds[0]
			: undefined;
	const point =
		mask.type === "freeform"
			? (mask.params.path.find(({ id }) => id === selectedPointId) ??
				mask.params.path[0])
			: undefined;
	const pointParams = getMaskPointParams(mask).filter(
		(param) => parseMaskPointParamKey(param.key)?.pointId === point?.id,
	);
	const numericParams = definition.params.filter(
		(param): param is NumberParamDefinition =>
			param.type === "number" &&
			(mask.type !== "pixelmask" || param.key === "feather") &&
			(definition.features.sizeMode !== "height-only" || param.key !== "width"),
	);
	const strokeAlignParam = definition.params.find(
		(param): param is SelectParamDefinition<string> =>
			param.key === "strokeAlign" && param.type === "select",
	);
	const previewStrokeColor = previewParam("strokeColor");

	return (
		<SectionFields>
			{mask.type === "freeform" && point && (
				<>
					<SectionField label={t("mask.control_point")}>
						<Select
							value={point.id}
							onValueChange={(pointId) =>
								editor.selection.setSelectedMaskPoints({
									selection: {
										trackId,
										elementId: animationContext.element.id,
										maskId: mask.id,
										pointIds: [pointId],
									},
								})
							}
						>
							<SelectTrigger>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{mask.params.path.map((candidate, index) => (
									<SelectItem key={candidate.id} value={candidate.id}>
										{t("mask.point_number", { index: index + 1 })}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</SectionField>
					{pointParams.map((param) => (
						<AnimatedMaskParamField
							key={param.key}
							param={param}
							mask={mask}
							trackId={trackId}
							animationContext={animationContext}
							previewParam={previewParam}
						/>
					))}
				</>
			)}
			{isTextMask(mask) && (
				<TextMaskFields
					mask={mask}
					previewParam={previewParam}
					onCommit={onCommit}
				/>
			)}
			{numericParams.map((param) =>
				mask.type === "pixelmask" ? (
					<PropertyParamField
						key={param.key}
						param={param}
						value={mask.params.feather}
						onPreview={previewParam(param.key)}
						onCommit={onCommit}
					/>
				) : (
					<AnimatedMaskParamField
						key={param.key}
						param={param}
						mask={mask}
						trackId={trackId}
						animationContext={animationContext}
						previewParam={previewParam}
					/>
				),
			)}
			{mask.type !== "pixelmask" && (
				<SectionField label={t("mask.stroke_color")}>
					<ColorPicker
						value={mask.params.strokeColor.replace(/^#/, "").toUpperCase()}
						onChange={(color) => previewStrokeColor(`#${color}`)}
						onChangeEnd={(color) => {
							previewStrokeColor(`#${color}`);
							onCommit();
						}}
					/>
				</SectionField>
			)}
			{mask.type !== "pixelmask" && strokeAlignParam && (
				<SectionField label={t(strokeAlignParam.label)}>
					<Select
						value={mask.params.strokeAlign}
						onValueChange={(value) => {
							previewParam("strokeAlign")(value);
							onCommit();
						}}
					>
						<SelectTrigger className="w-full">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{strokeAlignParam.options.map((option) => (
								<SelectItem key={option.value} value={option.value}>
									{t(option.label)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</SectionField>
			)}
		</SectionFields>
	);
}

function TextMaskFields({
	mask,
	previewParam,
	onCommit,
}: {
	mask: TextMask;
	previewParam: PreviewParamHandler;
	onCommit: () => void;
}) {
	const t = useT("editor.params");
	const content = usePropertyDraft({
		displayValue: mask.params.content,
		parse: (input) => input,
		onPreview: (value) => previewParam("content")(value),
		onCommit,
	});

	return (
		<>
			<SectionField label={t("mask.content")}>
				<Textarea
					value={content.displayValue}
					className="min-h-20"
					onFocus={content.onFocus}
					onChange={content.onChange}
					onBlur={content.onBlur}
				/>
			</SectionField>
			<SectionField label={t("mask.font")}>
				<FontPicker
					defaultValue={mask.params.fontFamily}
					onValueChange={(value) => {
						previewParam("fontFamily")(value);
						onCommit();
					}}
				/>
			</SectionField>
		</>
	);
}

function AnimatedMaskParamField({
	param,
	mask,
	trackId,
	animationContext: { element, localTime, isPlayheadWithinElementRange },
	previewParam,
}: {
	param: NumberParamDefinition;
	mask: Mask;
	trackId: string;
	animationContext: MaskAnimationContext;
	previewParam: PreviewParamHandler;
}) {
	const editor = useEditor();
	// The hook operates in storage units; registry bounds and steps describe
	// the original mask editor's display units.
	const storageParam = getMaskNumberParamDefinition({
		mask,
		paramKey: param.key,
	});
	if (!storageParam) {
		throw new Error(
			`Missing numeric mask animation definition for "${param.key}"`,
		);
	}
	const value = readMaskNumberParam(mask, param.key) ?? param.default;
	const animatedParam = useKeyframedParamProperty({
		param: storageParam,
		trackId,
		elementId: element.id,
		animations: element.animations,
		propertyPath: buildMaskParamPath({ maskId: mask.id, paramKey: param.key }),
		localTime,
		isPlayheadWithinElementRange,
		resolvedValue: value,
		buildBaseUpdates: ({ value: nextValue }) => ({
			masks: (element.masks ?? []).map(
				(rawMask): Mask =>
					rawMask.id !== mask.id
						? rawMask
						: writeMaskNumberParam(rawMask, param.key, Number(nextValue)),
			),
		}),
	});
	const isPercent = param.unit === "percent";
	const displayMultiplier = isPercent
		? 100 / (param.max ?? 100)
		: (param.displayMultiplier ?? 1);
	const isMaskDimension = param.key === "width" || param.key === "height";
	// Give the shared field display units explicitly so its number input and
	// slider share bounds, without changing shared multiplier behavior.
	const displayParam: NumberParamDefinition = {
		...param,
		default: param.default * displayMultiplier,
		min: isPercent ? 0 : param.min,
		max: isPercent ? 100 : param.max,
		step: isPercent ? 1 : param.step,
		displayMultiplier: 1,
		minFractionDigits: isMaskDimension ? 1 : (param.minFractionDigits ?? 0),
	};

	return (
		<fieldset
			className="min-w-0 border-0 p-0 m-0 disabled:pointer-events-none disabled:opacity-50"
			disabled={
				animatedParam.hasAnimatedKeyframes && !isPlayheadWithinElementRange
			}
		>
			<PropertyParamField
				param={displayParam}
				value={value * displayMultiplier}
				onPreview={(nextValue) => {
					const nativeValue = Number(nextValue) / displayMultiplier;
					if (parseMaskPointParamKey(param.key))
						animatedParam.onPreview(nativeValue);
					else previewParam(param.key)(nativeValue);
				}}
				onCommit={animatedParam.onCommit}
				invalidValue={isMaskDimension ? (param.min ?? 1) : undefined}
				onEmpty={
					isMaskDimension ? () => editor.timeline.discardPreview() : undefined
				}
				keyframe={{
					isActive: animatedParam.isKeyframedAtTime,
					isDisabled: !isPlayheadWithinElementRange,
					onToggle: animatedParam.toggleKeyframe,
				}}
			/>
		</fieldset>
	);
}
