"use client";

import { useCallback, useMemo, useState } from "react";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import type { TScene, TimelineElement } from "@/lib/timeline/types";
import type {
	TemplateCategory,
	AspectRatio,
	TemplateDefinition,
	TemplateParamDefinition,
	ParamBinding,
} from "@/lib/templates/types";
import {
	exportTemplate,
	type TemplateExportStage,
} from "@/services/template/template-export";
import { Progress } from "@/components/ui/progress";

const STAGE_LABEL_KEYS: Record<TemplateExportStage["stage"], string> = {
	collecting: "save_template.stages.collecting",
	encoding: "save_template.stages.encoding",
	writing: "save_template.stages.writing",
	finalizing: "save_template.stages.finalizing",
};

const CATEGORY_VALUES: readonly TemplateCategory[] = [
	"intro",
	"outro",
	"lower-third",
	"title-card",
	"text-animation",
	"logo-reveal",
	"photo-slideshow",
	"social-story",
	"social-post",
	"background",
	"overlay",
	"end-card",
	"bumper",
];

const ASPECT_RATIO_OPTIONS: { label: string; value: AspectRatio }[] = [
	{ label: "16:9", value: "16:9" },
	{ label: "9:16", value: "9:16" },
	{ label: "1:1", value: "1:1" },
	{ label: "3:4", value: "3:4" },
	{ label: "4:5", value: "4:5" },
];

interface BindableProperty {
	elementId: string;
	elementName: string;
	paramKey: string;
	paramLabel: string;
	type: "text" | "color" | "number";
}

function getBindableProperties(
	scene: TScene,
	t: (key: string, values?: Record<string, unknown>) => string,
): BindableProperty[] {
	const props: BindableProperty[] = [];
	const allTracks = [scene.tracks.main, ...scene.tracks.overlay];

	for (const track of allTracks) {
		for (const element of track.elements) {
			const el = element as TimelineElement;
			const name = el.name || el.id;
			const params = el.params as Record<string, unknown> | undefined;
			if (!params) continue;

			if (el.type === "text") {
				if ("text" in params || "content" in params) {
					props.push({
						elementId: el.id,
						elementName: name,
						paramKey: "text" in params ? "text" : "content",
						paramLabel: t("save_template.param_label", {
							name,
							kind: t("save_template.param_kinds.text"),
						}),
						type: "text",
					});
				}
				if ("color" in params) {
					props.push({
						elementId: el.id,
						elementName: name,
						paramKey: "color",
						paramLabel: t("save_template.param_label", {
							name,
							kind: t("save_template.param_kinds.color"),
						}),
						type: "color",
					});
				}
				if ("fontSize" in params) {
					props.push({
						elementId: el.id,
						elementName: name,
						paramKey: "fontSize",
						paramLabel: t("save_template.param_label", {
							name,
							kind: t("save_template.param_kinds.font_size"),
						}),
						type: "number",
					});
				}
			}

			if (el.type === "graphic") {
				if ("fill" in params || "color" in params) {
					const key = "fill" in params ? "fill" : "color";
					props.push({
						elementId: el.id,
						elementName: name,
						paramKey: key,
						paramLabel: t("save_template.param_label", {
							name,
							kind: t("save_template.param_kinds.fill"),
						}),
						type: "color",
					});
				}
			}
		}
	}

	return props;
}

interface SaveAsTemplateDialogProps {
	isOpen: boolean;
	onOpenChange: (open: boolean) => void;
	scene: TScene;
}

export function SaveAsTemplateDialog({
	isOpen,
	onOpenChange,
	scene,
}: SaveAsTemplateDialogProps) {
	const editor = useEditor();
	const t = useT("editor.dialogs");

	const [step, setStep] = useState<"metadata" | "params">("metadata");
	const [name, setName] = useState(
		() => scene.name || t("save_template.default_name"),
	);
	const [description, setDescription] = useState("");
	const [category, setCategory] = useState<TemplateCategory>("intro");
	const [aspectRatio, setAspectRatio] = useState<AspectRatio>("16:9");
	const [tags, setTags] = useState("");
	const [selectedBindings, setSelectedBindings] = useState<Set<string>>(
		new Set(),
	);
	const [saving, setSaving] = useState(false);
	const [saveStage, setSaveStage] = useState<TemplateExportStage | null>(null);

	const bindableProps = useMemo(
		() => getBindableProperties(scene, t),
		[scene, t],
	);

	const handleOpenChange = useCallback(
		(open: boolean) => {
			if (!open) {
				setStep("metadata");
				setSelectedBindings(new Set());
				setSaving(false);
			}
			onOpenChange(open);
		},
		[onOpenChange],
	);

	const handleNextStep = useCallback(() => {
		if (!name.trim()) return;
		setStep("params");
	}, [name]);

	const toggleBinding = useCallback((key: string) => {
		setSelectedBindings((prev) => {
			const next = new Set(prev);
			if (next.has(key)) {
				next.delete(key);
			} else {
				next.add(key);
			}
			return next;
		});
	}, []);

	const handleSave = useCallback(async () => {
		setSaving(true);
		let template: TemplateDefinition | null = null;
		try {
			const params: TemplateParamDefinition[] = [];
			for (const bp of bindableProps) {
				const bindingKey = `${bp.elementId}:${bp.paramKey}`;
				if (!selectedBindings.has(bindingKey)) continue;

				const binding: ParamBinding = {
					target: {
						type: "element-prop",
						elementId: bp.elementId,
						path: `params.${bp.paramKey}`,
					},
				};

				const paramType =
					bp.type === "text"
						? "text"
						: bp.type === "color"
							? "color"
							: "number";
				const defaultValue = getDefaultValue(scene, bp.elementId, bp.paramKey);

				params.push({
					key: `${bp.elementId}_${bp.paramKey}`,
					label: bp.paramLabel,
					type: paramType,
					default: defaultValue,
					bindings: [binding],
					group: bp.elementName,
				});
			}

			const tagList = tags
				.split(",")
				.map((tag) => tag.trim())
				.filter(Boolean);

			template = await editor.templates.saveAsTemplate(scene, {
				name: name.trim(),
				description,
				category,
				aspectRatio,
				tags: tagList,
				params,
				duration: computeSceneDuration(scene),
			});

			// The library save is the primary operation and has already
			// succeeded; the .rimt file export is a bonus. A cancelled
			// save-picker (AbortError) must not roll the template back out of
			// the library, and a real export failure is reported while keeping
			// the saved template usable.
			try {
				await exportTemplate(template, setSaveStage);
			} catch (error) {
				if (!(error instanceof DOMException && error.name === "AbortError")) {
					toast.error(t("save_template.toast_export_failed"), {
						description: error instanceof Error ? error.message : undefined,
					});
				}
			} finally {
				setSaveStage(null);
			}
			handleOpenChange(false);
		} catch (error) {
			// Save itself failed — nothing persisted; surface and keep the
			// dialog open so the user can retry without re-entering metadata.
			if (!(error instanceof DOMException && error.name === "AbortError")) {
				console.error("Failed to save template:", error);
			}
		} finally {
			setSaving(false);
		}
	}, [
		editor.templates,
		scene,
		name,
		description,
		category,
		aspectRatio,
		tags,
		bindableProps,
		selectedBindings,
		handleOpenChange,
		t,
	]);

	return (
		<Dialog open={isOpen} onOpenChange={handleOpenChange}>
			<DialogContent className="max-w-md">
				<DialogHeader>
					<DialogTitle>
						{step === "metadata"
							? t("save_template.title_metadata")
							: t("save_template.title_params")}
					</DialogTitle>
				</DialogHeader>
				<DialogDescription className="sr-only">
					{t("save_template.dialog_description")}
				</DialogDescription>

				{step === "metadata" ? (
					<>
						<DialogBody className="gap-3">
							<div className="flex flex-col gap-1.5">
								<Label>{t("save_template.fields.name_label")}</Label>
								<Input
									value={name}
									onChange={(e) => setName(e.target.value)}
									placeholder={t("save_template.fields.name_placeholder")}
								/>
							</div>

							<div className="flex flex-col gap-1.5">
								<Label>{t("save_template.fields.description_label")}</Label>
								<Textarea
									value={description}
									onChange={(e) => setDescription(e.target.value)}
									placeholder={t(
										"save_template.fields.description_placeholder",
									)}
									rows={2}
								/>
							</div>

							<div className="grid grid-cols-2 gap-3">
								<div className="flex flex-col gap-1.5">
									<Label>{t("save_template.fields.category_label")}</Label>
									<Select
										value={category}
										onValueChange={(v) => setCategory(v as TemplateCategory)}
									>
										<SelectTrigger className="h-8 text-xs">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											{CATEGORY_VALUES.map((cat) => (
												<SelectItem key={cat} value={cat}>
													{t(`save_template.categories.${cat}`)}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</div>

								<div className="flex flex-col gap-1.5">
									<Label>{t("save_template.fields.aspect_ratio_label")}</Label>
									<Select
										value={aspectRatio}
										onValueChange={(v) => setAspectRatio(v as AspectRatio)}
									>
										<SelectTrigger className="h-8 text-xs">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											{ASPECT_RATIO_OPTIONS.map((opt) => (
												<SelectItem key={opt.value} value={opt.value}>
													{opt.label}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</div>
							</div>

							<div className="flex flex-col gap-1.5">
								<Label>{t("save_template.fields.tags_label")}</Label>
								<Input
									value={tags}
									onChange={(e) => setTags(e.target.value)}
									placeholder={t("save_template.fields.tags_placeholder")}
								/>
							</div>
						</DialogBody>

						<DialogFooter>
							<Button variant="outline" onClick={() => handleOpenChange(false)}>
								{t("save_template.actions.cancel")}
							</Button>
							<Button onClick={handleNextStep} disabled={!name.trim()}>
								{t("save_template.actions.next")}
							</Button>
						</DialogFooter>
					</>
				) : (
					<>
						<DialogBody className="gap-2">
							<p className="text-xs text-muted-foreground">
								{t("save_template.params_hint")}
							</p>

							{bindableProps.length === 0 ? (
								<p className="text-xs text-muted-foreground py-4 text-center">
									{t("save_template.params_empty")}
								</p>
							) : (
								<div className="flex flex-col gap-1.5 max-h-64 overflow-y-auto">
									{bindableProps.map((bp) => {
										const key = `${bp.elementId}:${bp.paramKey}`;
										const checkboxId = `template-binding-${key}`;
										return (
											<label
												htmlFor={checkboxId}
												key={key}
												className="flex items-center gap-2 rounded px-2 py-1.5 hover:bg-accent cursor-pointer"
											>
												<Checkbox
													id={checkboxId}
													checked={selectedBindings.has(key)}
													onCheckedChange={() => toggleBinding(key)}
												/>
												<span className="text-xs">{bp.paramLabel}</span>
												<span className="ml-auto text-[10px] text-muted-foreground rounded bg-accent px-1">
													{t(`save_template.param_types.${bp.type}`)}
												</span>
											</label>
										);
									})}
								</div>
							)}
						</DialogBody>

						<DialogFooter>
							<Button variant="outline" onClick={() => setStep("metadata")}>
								{t("save_template.actions.back")}
							</Button>
							<Button onClick={handleSave} disabled={saving}>
								{saving
									? t("save_template.actions.saving")
									: t("save_template.actions.save")}
							</Button>
						</DialogFooter>
						{saving && saveStage && (
							<div className="flex flex-col gap-1.5 px-6 pb-4">
								<div className="flex items-center justify-between text-xs text-muted-foreground">
									<span>
										{t(STAGE_LABEL_KEYS[saveStage.stage])}
										{saveStage.assetName ? `: ${saveStage.assetName}` : ""}
									</span>
									<span>{Math.round(saveStage.fraction * 100)}%</span>
								</div>
								<Progress value={saveStage.fraction * 100} className="h-2" />
							</div>
						)}
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}

function getDefaultValue(
	scene: TScene,
	elementId: string,
	paramKey: string,
): string | number | boolean {
	const allTracks = [scene.tracks.main, ...scene.tracks.overlay];
	for (const track of allTracks) {
		for (const element of track.elements) {
			if (element.id === elementId) {
				const params = element.params as Record<string, unknown> | undefined;
				if (params && paramKey in params) {
					const val = params[paramKey];
					if (
						typeof val === "string" ||
						typeof val === "number" ||
						typeof val === "boolean"
					) {
						return val;
					}
				}
				return "";
			}
		}
	}
	return "";
}

function computeSceneDuration(scene: TScene): number {
	let maxEnd = 0;
	const allTracks = [
		scene.tracks.main,
		...scene.tracks.overlay,
		...scene.tracks.audio,
	];
	for (const track of allTracks) {
		for (const element of track.elements) {
			const el = element as { startTime: number; duration: number };
			const end = el.startTime + el.duration;
			if (end > maxEnd) maxEnd = end;
		}
	}
	return maxEnd;
}
