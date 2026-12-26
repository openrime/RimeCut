"use client";

import { useState } from "react";
import type { TransitionRef } from "@/lib/timeline/types";
import type { VideoTrack } from "@/lib/timeline/types";
import type { ParamValues } from "@/lib/params";
import { transitionsRegistry } from "@/lib/transitions";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import { toast } from "sonner";
import type { TransitionEditResult } from "@/core/managers/transition-intent";
import { PropertyParamField } from "./components/property-param-field";
import {
	Section,
	SectionContent,
	SectionHeader,
	SectionTitle,
	SectionFields,
} from "@/components/section";
import { Button } from "@/components/ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { HugeiconsIcon } from "@hugeicons/react";
import { Delete02Icon } from "@hugeicons/core-free-icons";
import { ScrollArea } from "@/components/ui/scroll-area";

export function TransitionPropertiesPanel({
	transitionRef,
}: {
	transitionRef: TransitionRef;
}) {
	const t = useT("editor.panels");
	const editor = useEditor();
	const scene = useEditor((e) => e.scenes.getActiveSceneOrNull());

	if (!scene) return null;

	const allTracks = [
		scene.tracks.main,
		...(scene.tracks.overlay.filter((t) => t.type === "video") as VideoTrack[]),
	];
	const track = allTracks.find((t) => t.id === transitionRef.trackId);
	const transition = track?.transitions?.find(
		(t) => t.id === transitionRef.transitionId,
	);

	if (!track || !transition) return null;

	const definition = transitionsRegistry.get(transition.type);
	const allTransitions = transitionsRegistry.getAll();

	const target = {
		mode: "exact" as const,
		sourceTrackId: track.id,
		transitionId: transition.id,
	};
	const reportResult = (result: TransitionEditResult) => {
		if (result.status === "failed") toast.error(result.error.message);
	};
	const reportError = (error: unknown) => {
		console.error("Failed to edit transition:", error);
		toast.error(error instanceof Error ? error.message : String(error));
	};
	const handleTypeChange = (newType: string) => {
		void editor.timeline
			.changeTransitionType({ target, newType })
			.then(reportResult)
			.catch(reportError);
	};

	const handleDurationChange = (seconds: number) => {
		void editor.timeline
			.setTransitionDuration({
				target,
				duration: seconds * TICKS_PER_SECOND,
				policy: "properties",
			})
			.then(reportResult)
			.catch(reportError);
	};

	const handleParamCommit = (params: ParamValues) => {
		void editor.timeline
			.updateTransitionParams({ target, params })
			.then(reportResult)
			.catch(reportError);
	};

	const handleRemove = () => {
		void editor.timeline
			.removeTransition({ target })
			.then((result) => {
				if (
					result.status === "failed" &&
					result.error.code === "project-command-rejected" &&
					result.error.detail?.reason === "element-not-found" &&
					result.error.message === "transition not found"
				)
					return;
				reportResult(result);
			})
			.catch(reportError);
	};

	return (
		<div className="panel bg-background flex h-full overflow-hidden rounded-sm border">
			<ScrollArea className="flex-1 scrollbar-hidden">
				<div className="flex flex-col">
					<div className="border-b px-3.5 h-11 shrink-0 flex items-center">
						<SectionTitle>{t("properties.transition.title")}</SectionTitle>
					</div>

					<Section showTopBorder={false}>
						<SectionHeader>
							<SectionTitle>{t("properties.transition.type")}</SectionTitle>
						</SectionHeader>
						<SectionContent className="p-0">
							<div className="px-4 py-2">
								<Select
									value={transition.type}
									onValueChange={handleTypeChange}
								>
									<SelectTrigger
										className="w-full"
										aria-label={t("properties.transition.type_aria")}
									>
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{allTransitions.map((item) => (
											<SelectItem key={item.type} value={item.type}>
												{item.name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
						</SectionContent>
					</Section>

					<Separator />

					<Section showTopBorder={false}>
						<SectionHeader>
							<SectionTitle>{t("properties.transition.duration")}</SectionTitle>
						</SectionHeader>
						<SectionContent className="p-0">
							<div className="px-4 py-2">
								<DurationField
									value={transition.duration / TICKS_PER_SECOND}
									onChange={handleDurationChange}
								/>
							</div>
						</SectionContent>
					</Section>

					{definition.params.length > 0 && (
						<>
							<Separator />
							<TransitionParams
								definition={definition}
								params={transition.params}
								onCommit={handleParamCommit}
							/>
						</>
					)}

					<Separator />

					<div className="px-4 py-4">
						<Button
							variant="destructive"
							aria-label={t("properties.transition.remove_aria")}
							data-testid="remove-transition"
							size="sm"
							className="w-full"
							onClick={handleRemove}
						>
							<HugeiconsIcon icon={Delete02Icon} size={14} />
							{t("properties.transition.remove")}
						</Button>
					</div>
				</div>
			</ScrollArea>
		</div>
	);
}

function DurationField({
	value,
	onChange,
}: {
	value: number;
	onChange: (value: number) => void;
}) {
	const t = useT("editor.panels");
	const [draft, setDraft] = useState<string | null>(null);
	const displayValue = draft ?? value.toFixed(2);

	return (
		<div className="flex items-center gap-2">
			<input
				type="number"
				aria-label={t("properties.transition.duration_aria")}
				data-testid="transition-duration-field"
				className="bg-secondary text-foreground w-full rounded-md border px-2.5 py-1.5 text-sm"
				value={displayValue}
				step={0.1}
				onChange={(e) => setDraft(e.target.value)}
				onBlur={() => {
					if (draft !== null) {
						const parsed = Number.parseFloat(draft);
						if (!Number.isNaN(parsed) && parsed > 0) {
							onChange(parsed);
						}
						setDraft(null);
					}
				}}
				onKeyDown={(e) => {
					if (e.key === "Enter") {
						(e.target as HTMLInputElement).blur();
					}
				}}
			/>
			<span className="text-muted-foreground text-xs shrink-0">
				{t("properties.transition.seconds_unit")}
			</span>
		</div>
	);
}

function TransitionParams({
	definition,
	params,
	onCommit,
}: {
	definition: { params: import("@/lib/params").ParamDefinition[] };
	params: ParamValues;
	onCommit: (params: ParamValues) => void;
}) {
	const t = useT("editor.panels");
	const [draft, setDraft] = useState<ParamValues>({});

	const currentParams = { ...params, ...draft };

	const previewParam = (key: string) => (value: number | string | boolean) => {
		setDraft((prev) => ({ ...prev, [key]: value }));
	};

	const handleCommit = () => {
		if (Object.keys(draft).length > 0) {
			onCommit(currentParams);
			setDraft({});
		}
	};

	return (
		<Section showTopBorder={false}>
			<SectionHeader>
				<SectionTitle>{t("properties.transition.parameters")}</SectionTitle>
			</SectionHeader>
			<SectionContent className="p-0">
				<SectionFields>
					{definition.params.map((param) => (
						<div key={param.key} className="flex flex-col gap-3.5">
							<div className="px-4">
								<PropertyParamField
									param={param}
									value={currentParams[param.key] ?? param.default}
									onPreview={previewParam(param.key)}
									onCommit={handleCommit}
								/>
							</div>
							<Separator />
						</div>
					))}
				</SectionFields>
			</SectionContent>
		</Section>
	);
}
