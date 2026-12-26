"use client";

import { useEffect, useRef, useState } from "react";
import type { ParamDefinition, NumberParamDefinition } from "@/lib/params";
import {
	formatNumberForDisplay,
	getFractionDigitsForStep,
	snapToStep,
} from "@/utils/math";
import { SectionField } from "@/components/section";
import { NumberField } from "@/components/ui/number-field";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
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
import { usePropertyDraft } from "../hooks/use-property-draft";
import { KeyframeToggle } from "./keyframe-toggle";
import { useT } from "@/lib/i18n";

/**
 * `param.label` and `option.label` are treated as i18n keys relative to
 * `editor.params` (built-in params) or `plugin.*` (plugin params, when
 * they migrate).
 *
 * The formatter returns the key verbatim on miss, so:
 *  - Legacy string labels like `"Position X"` render unchanged (miss →
 *    the string itself is what shows).
 *  - Migrated keys like `"element.transform.position_x"` resolve to the
 *    localized value.
 *
 * When we ship the params-registry migration in the same PR, the
 * warnings for legacy strings disappear because there are no legacy
 * strings left in the built-in set.
 */
function translateParamLabel(
	t: (key: string, values?: Record<string, unknown>) => string,
	label: string,
): string {
	const translated = t(label);
	return translated === `editor.params.${label}` ? label : translated;
}

export function PropertyParamField({
	param,
	value,
	onPreview,
	onCommit,
	keyframe,
	invalidValue,
	onEmpty,
}: {
	param: ParamDefinition;
	value: number | string | boolean;
	onPreview: (value: number | string | boolean) => void;
	onCommit: () => void;
	keyframe?: {
		isActive: boolean;
		isDisabled: boolean;
		onToggle: () => void;
	};
	invalidValue?: number;
	onEmpty?: () => void;
}) {
	const t = useT("editor.params");
	const label = translateParamLabel(t, param.label);
	return (
		<SectionField
			label={label}
			beforeLabel={
				keyframe ? (
					<KeyframeToggle
						isActive={keyframe.isActive}
						isDisabled={keyframe.isDisabled}
						title={t("keyframe.toggle_hint", { label: label.toLowerCase() })}
						onToggle={keyframe.onToggle}
					/>
				) : undefined
			}
		>
			<ParamInput
				param={param}
				value={value}
				onPreview={onPreview}
				onCommit={onCommit}
				invalidValue={invalidValue}
				onEmpty={onEmpty}
			/>
		</SectionField>
	);
}

function ParamInput({
	param,
	value,
	onPreview,
	onCommit,
	invalidValue,
	onEmpty,
}: {
	param: ParamDefinition;
	value: number | string | boolean;
	onPreview: (value: number | string | boolean) => void;
	onCommit: () => void;
	invalidValue?: number;
	onEmpty?: () => void;
}) {
	const t = useT("editor.params");
	const panelT = useT("editor.panels");
	if (param.type === "text") {
		return (
			<TextParamField
				value={String(value)}
				onPreview={onPreview}
				onCommit={onCommit}
			/>
		);
	}
	if (param.type === "number") {
		return (
			<NumberParamField
				param={param}
				value={typeof value === "number" ? value : Number(value)}
				onPreview={onPreview}
				onCommit={onCommit}
				invalidValue={invalidValue}
				onEmpty={onEmpty}
			/>
		);
	}

	if (param.type === "font") {
		return (
			<FontPicker
				defaultValue={String(value)}
				onValueChange={(family) => {
					onPreview(family);
					onCommit();
				}}
			/>
		);
	}

	if (param.type === "boolean") {
		return (
			<Switch
				checked={Boolean(value)}
				onCheckedChange={(checked) => {
					onPreview(checked);
					onCommit();
				}}
			/>
		);
	}

	if (param.type === "select") {
		return (
			<Select
				value={String(value)}
				onValueChange={(selected) => {
					onPreview(selected);
					onCommit();
				}}
			>
				<SelectTrigger className="w-full">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{param.options.map((option) => (
						<SelectItem key={option.value} value={option.value}>
							{translateParamLabel(t, option.label)}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		);
	}

	if (param.type === "color") {
		return (
			<ColorPicker
				value={String(value).replace(/^#/, "").toUpperCase()}
				onChange={(color) => onPreview(`#${color}`)}
				onChangeEnd={(color) => {
					onPreview(`#${color}`);
					onCommit();
				}}
			/>
		);
	}

	if (param.type === "file") {
		const rawValue = String(value);
		const displayName = rawValue.startsWith("blob:")
			? panelT("properties.param_file_custom")
			: rawValue.replace(/.*\//, "").replace(/\.png$/i, "");
		return (
			<div className="flex items-center gap-1.5">
				<span className="truncate text-xs text-muted-foreground flex-1">
					{displayName}
				</span>
				<label className="cursor-pointer rounded bg-muted px-2 py-1 text-xs hover:bg-muted/80">
					{panelT("properties.param_file_browse")}
					<input
						type="file"
						accept={param.accept ?? "image/png"}
						className="hidden"
						onChange={(e) => {
							const file = e.target.files?.[0];
							if (file) {
								const url = URL.createObjectURL(file);
								onPreview(url);
								onCommit();
							}
						}}
					/>
				</label>
			</div>
		);
	}

	return null;
}

function TextParamField({
	value,
	onPreview,
	onCommit,
}: {
	value: string;
	onPreview: (value: string) => void;
	onCommit: () => void;
}) {
	const draft = usePropertyDraft({
		displayValue: value,
		parse: (input) => input,
		onPreview,
		onCommit,
		supportsExpressions: false,
	});
	const isComposing = useRef(false);
	const blurredDuringComposition = useRef(false);
	return (
		<Textarea
			value={draft.displayValue}
			className="min-h-20"
			onFocus={draft.onFocus}
			onChange={draft.onChange}
			onCompositionStart={() => {
				isComposing.current = true;
			}}
			onCompositionEnd={() => {
				isComposing.current = false;
				if (blurredDuringComposition.current) {
					blurredDuringComposition.current = false;
					draft.onBlur();
				}
			}}
			onBlur={() => {
				if (isComposing.current) {
					blurredDuringComposition.current = true;
					return;
				}
				draft.onBlur();
			}}
			onKeyDown={(event) => event.stopPropagation()}
		/>
	);
}

function NumberParamField({
	param,
	value,
	onPreview,
	onCommit,
	invalidValue,
	onEmpty,
}: {
	param: NumberParamDefinition;
	value: number;
	onPreview: (value: number) => void;
	onCommit: () => void;
	invalidValue?: number;
	onEmpty?: () => void;
}) {
	const {
		min,
		max,
		sliderMin = min,
		sliderMax = max,
		step,
		displayMultiplier = 1,
		minFractionDigits = 0,
	} = param;
	const latestOnCommitRef = useRef(onCommit);
	latestOnCommitRef.current = onCommit;
	const pendingCommitRef = useRef(false);
	const [sliderValue, setSliderValue] = useState<number | null>(null);
	const [commitTick, setCommitTick] = useState(0);
	const propDisplayValue = value * displayMultiplier;
	const displayValue = sliderValue ?? propDisplayValue;
	const clampDisplayValue = (nextDisplayValue: number) =>
		Math.max(
			min ?? Number.NEGATIVE_INFINITY,
			max !== undefined ? Math.min(max, nextDisplayValue) : nextDisplayValue,
		);
	const clampSliderValue = (nextDisplayValue: number) =>
		Math.max(
			sliderMin ?? Number.NEGATIVE_INFINITY,
			sliderMax !== undefined
				? Math.min(sliderMax, nextDisplayValue)
				: nextDisplayValue,
		);

	const previewFromDisplay = (displayVal: number) => {
		const clamped = clampDisplayValue(snapToStep({ value: displayVal, step }));
		onPreview(clamped / displayMultiplier);
	};

	const sliderPreview = (displayVal: number) => {
		const clamped = clampDisplayValue(snapToStep({ value: displayVal, step }));
		setSliderValue(clamped);
		onPreview(clamped / displayMultiplier);
	};

	const handleValueCommit = (commitVal?: number) => {
		if (commitVal !== undefined) {
			sliderPreview(commitVal);
		}
		pendingCommitRef.current = true;
		setCommitTick((t) => t + 1);
	};

	useEffect(() => {
		if (commitTick === 0 || !pendingCommitRef.current) return;
		pendingCommitRef.current = false;
		latestOnCommitRef.current();
		setSliderValue(null);
	}, [commitTick]);

	useEffect(
		() => () => {
			if (!pendingCommitRef.current) return;
			pendingCommitRef.current = false;
			latestOnCommitRef.current();
		},
		[],
	);

	const maxFractionDigits = getFractionDigitsForStep({ step });

	const typedPreviewRef = useRef(false);
	const draft = usePropertyDraft({
		displayValue: formatNumberForDisplay({
			value: displayValue,
			minFractionDigits,
			maxFractionDigits,
		}),
		parse: (input) => {
			const trimmed = input.trim();
			if (!trimmed) return null;
			const parsed =
				invalidValue === undefined ? parseFloat(trimmed) : Number(trimmed);
			if (Number.isNaN(parsed) || !Number.isFinite(parsed)) return null;
			return clampDisplayValue(snapToStep({ value: parsed, step }));
		},
		onPreview: (displayVal) => {
			typedPreviewRef.current = true;
			previewFromDisplay(displayVal);
		},
		onEmpty: onEmpty
			? () => {
					if (!typedPreviewRef.current) return;
					typedPreviewRef.current = false;
					onEmpty();
				}
			: undefined,
		onInvalid:
			invalidValue === undefined
				? undefined
				: () => previewFromDisplay(invalidValue),
		onCommit,
	});

	const handleReset = () => {
		onPreview(param.default);
		onCommit();
	};

	// Separate slider bounds preserve the wider numeric input contract.

	return (
		<div className="flex flex-col gap-1.5">
			<NumberField
				value={draft.displayValue}
				icon={param.shortLabel}
				onFocus={() => {
					typedPreviewRef.current = false;
					draft.onFocus();
				}}
				onChange={draft.onChange}
				onBlur={draft.onBlur}
				onScrub={previewFromDisplay}
				onScrubEnd={onCommit}
				onReset={handleReset}
			/>
			{sliderMin !== undefined && sliderMax !== undefined && (
				<Slider
					min={sliderMin * displayMultiplier}
					max={sliderMax * displayMultiplier}
					step={step}
					value={[clampSliderValue(displayValue)]}
					onValueChange={([v]) => sliderPreview(v)}
					onValueCommit={([v]) => handleValueCommit(v)}
				/>
			)}
		</div>
	);
}
