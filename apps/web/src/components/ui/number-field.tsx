"use client";

import { cn } from "@/utils/ui";
import { clamp } from "@/utils/math";
import { useRef, useState, type ComponentProps } from "react";
import { useFocusLock } from "@/hooks/use-focus-lock";
import { Button } from "@/components/ui/button";
import { HugeiconsIcon } from "@hugeicons/react";
import { UndoIcon } from "@hugeicons/core-free-icons";
import { useT } from "@/lib/i18n";

const SUFFIX_GAP_PX = 6;

const DRAG_SENSITIVITIES = {
	default: 1,
	slow: 0.5,
} as const;

type DragSensitivity = "default" | "slow";

type ScrubRange = {
	from: number;
	to: number;
	pixelsPerUnit: number;
};

type ScrubClamp = {
	min?: number;
	max?: number;
};

function clampScrubValue({
	value,
	min,
	max,
}: {
	value: number;
	min?: number;
	max?: number;
}): number {
	if (min != null && max != null) return clamp({ value, min, max });
	if (min != null) return Math.max(min, value);
	if (max != null) return Math.min(max, value);
	return value;
}

function getActiveRange({
	value,
	direction,
	ranges,
}: {
	value: number;
	direction: number;
	ranges: readonly ScrubRange[];
}): ScrubRange | undefined {
	return ranges.find((range) =>
		direction > 0
			? value >= range.from && value < range.to
			: value > range.from && value <= range.to,
	);
}

function scrubAcrossRanges({
	startValue,
	pixelDelta,
	ranges,
	min,
	max,
}: {
	startValue: number;
	pixelDelta: number;
	ranges: readonly ScrubRange[];
	min?: number;
	max?: number;
}): number {
	let currentValue = clampScrubValue({ value: startValue, min, max });
	let remainingPixels = pixelDelta;

	while (remainingPixels !== 0) {
		const direction = Math.sign(remainingPixels);

		const range = getActiveRange({ value: currentValue, direction, ranges });
		if (!range) break;

		const boundary = direction > 0 ? range.to : range.from;
		const pixelsToBoundary =
			Math.abs(boundary - currentValue) * range.pixelsPerUnit;

		if (Math.abs(remainingPixels) <= pixelsToBoundary) {
			currentValue += remainingPixels / range.pixelsPerUnit;
			break;
		}

		currentValue = boundary;
		remainingPixels -= direction * pixelsToBoundary;
	}

	return clampScrubValue({ value: currentValue, min, max });
}

interface NumberFieldProps
	extends Omit<ComponentProps<"input">, "size" | "type"> {
	icon?: React.ReactNode;
	suffix?: string;
	suffixClassName?: string;
	dragSensitivity?: DragSensitivity;
	scrubRanges?: readonly ScrubRange[];
	scrubClamp?: ScrubClamp;
	onScrub?: (value: number) => void;
	onScrubEnd?: () => void;
	allowExpressions?: boolean;
	onReset?: () => void;
	isDefault?: boolean;
}

function NumberField({
	className,
	icon,
	suffix,
	suffixClassName,
	disabled,
	dragSensitivity = "default",
	scrubRanges,
	scrubClamp,
	onScrub,
	onScrubEnd,
	value,
	allowExpressions = true,
	onKeyDown,
	onFocus,
	onBlur,
	onMouseDown,
	onReset,
	isDefault = false,
	ref,
	...props
}: NumberFieldProps & { ref?: React.Ref<HTMLInputElement> }) {
	const t = useT("common");
	const iconRef = useRef<HTMLButtonElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const startValueRef = useRef(0);
	const cumulativeDeltaRef = useRef(0);
	const [isInputFocused, setIsInputFocused] = useState(false);
	// Ghost text mirrors the input value so the flex slot sizes to content.
	// The input is positioned absolutely over the ghost, and the suffix sits
	// after the ghost via flex `gap` — the browser's own layout pass places
	// everything with no per-render `useLayoutEffect` / `getComputedStyle`
	// / `offsetWidth` measurement. This matters because animated numeric
	// inputs (for example animated plugin keyframe playback) can render 60×/s;
	// a synchronous layout measure inside `useLayoutEffect` would starve
	// the compositor rAF.
	const ghostValue = Array.isArray(value)
		? value.join(", ")
		: String(value ?? "");

	const { containerRef: wrapperRef } = useFocusLock<HTMLDivElement>({
		isActive: isInputFocused,
		onDismiss: () => inputRef.current?.blur(),
		cursor: "text",
		allowSelector: "input, textarea, [contenteditable]",
	});

	const handleIconPointerDown = (event: React.PointerEvent) => {
		if (!onScrub || disabled || event.button !== 0) return;
		const parsed = parseFloat(String(value ?? "0"));
		startValueRef.current = Number.isNaN(parsed) ? 0 : parsed;
		cumulativeDeltaRef.current = 0;
		let hasReceivedFirstMove = false;
		iconRef.current?.requestPointerLock();

		const handlePointerMove = (moveEvent: PointerEvent) => {
			// first movementX after pointer lock often contains a bogus warp delta
			if (!hasReceivedFirstMove) {
				hasReceivedFirstMove = true;
				return;
			}
			cumulativeDeltaRef.current += moveEvent.movementX;
			const newValue = scrubRanges
				? scrubAcrossRanges({
						startValue: startValueRef.current,
						pixelDelta: cumulativeDeltaRef.current,
						ranges: scrubRanges,
						min: scrubClamp?.min,
						max: scrubClamp?.max,
					})
				: startValueRef.current +
					cumulativeDeltaRef.current * DRAG_SENSITIVITIES[dragSensitivity];
			onScrub(newValue);
		};

		const handlePointerUp = () => {
			document.removeEventListener("pointermove", handlePointerMove);
			document.removeEventListener("pointerup", handlePointerUp);
			document.exitPointerLock();
			onScrubEnd?.();
		};

		document.addEventListener("pointermove", handlePointerMove);
		document.addEventListener("pointerup", handlePointerUp);
	};

	const canScrub = Boolean(icon && onScrub);

	// When a suffix is present we lay the input on top of an invisible ghost
	// that mirrors the current value. The ghost drives the natural width of
	// the flex slot; the input is absolutely positioned to overlay it. The
	// suffix then sits as a normal flex sibling with a fixed `gap` — the
	// browser handles all positioning during its normal layout pass, no
	// `useLayoutEffect` measurement needed. Without a suffix we just render
	// the input as a normal flex-fill child.
	const inputClassName =
		"text-sm leading-none bg-transparent outline-none min-w-0 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none";
	const inputEventHandlers = {
		onMouseDown: (event: React.MouseEvent<HTMLInputElement>) => {
			const inputElement = event.currentTarget;
			const shouldPreventNativeCaretPlacement =
				event.button === 0 && document.activeElement !== inputElement;
			if (shouldPreventNativeCaretPlacement) {
				event.preventDefault();
				inputElement.focus();
				inputElement.select();
			}
			onMouseDown?.(event);
		},
		onFocus: (event: React.FocusEvent<HTMLInputElement>) => {
			setIsInputFocused(true);
			event.currentTarget.select();
			onFocus?.(event);
		},
		onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
			const shouldBlurInput = event.key === "Enter" || event.key === "Escape";
			if (shouldBlurInput) event.currentTarget.blur();
			onKeyDown?.(event);
		},
		onBlur: (event: React.FocusEvent<HTMLInputElement>) => {
			setIsInputFocused(false);
			onBlur?.(event);
		},
	};

	const inputNode = suffix ? (
		<span className="relative inline-flex items-center min-w-0">
			<span
				className="invisible whitespace-pre text-sm leading-none pointer-events-none min-w-[1ch]"
				aria-hidden="true"
			>
				{ghostValue}
			</span>
			<input
				type={allowExpressions ? "text" : "number"}
				inputMode={allowExpressions ? "decimal" : undefined}
				ref={inputRef}
				disabled={disabled}
				value={value}
				className={cn(inputClassName, "absolute inset-0 w-full")}
				{...inputEventHandlers}
				{...props}
			/>
		</span>
	) : (
		<input
			type={allowExpressions ? "text" : "number"}
			inputMode={allowExpressions ? "decimal" : undefined}
			ref={inputRef}
			disabled={disabled}
			value={value}
			className={cn(inputClassName, "flex-1")}
			{...inputEventHandlers}
			{...props}
		/>
	);

	return (
		<div
			ref={wrapperRef}
			className={cn(
				"border-border bg-accent flex h-7 w-full min-w-0 items-center rounded-md border text-sm outline-none cursor-text disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 focus-within:border-primary focus-within:ring-0 focus-within:ring-primary/10 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40",
				disabled && "pointer-events-none cursor-not-allowed opacity-50",
				className,
			)}
		>
			{icon &&
				(canScrub ? (
					<button
						ref={iconRef}
						type="button"
						aria-label={t("ui.number_field.scrub")}
						disabled={disabled}
						className="text-muted-foreground [&_svg]:size-3.5! shrink-0 select-none pl-2.5 text-sm leading-none cursor-ew-resize"
						onMouseDown={(event) => event.preventDefault()}
						onPointerDown={handleIconPointerDown}
					>
						{icon}
					</button>
				) : (
					<span className="text-muted-foreground [&_svg]:size-3.5! shrink-0 select-none pl-2.5 text-sm leading-none">
						{icon}
					</span>
				))}
			<span
				className={cn(
					"flex flex-1 min-w-0 items-center",
					icon ? "px-1.5" : "pl-2.5",
					onReset ? "pr-0" : "pr-2.5",
				)}
				style={{ columnGap: SUFFIX_GAP_PX }}
			>
				{inputNode}
				{suffix && (
					<span
						className={cn(
							"select-none pointer-events-none text-sm leading-none shrink-0",
							suffixClassName,
						)}
					>
						{suffix}
					</span>
				)}
			</span>
			{onReset && !isDefault && (
				<div className="shrink-0 pr-2 flex items-center">
					<Button
						variant="text"
						size="text"
						aria-label={t("ui.number_field.reset")}
						onClick={onReset}
					>
						<HugeiconsIcon icon={UndoIcon} className="size-3.5!" />
					</Button>
				</div>
			)}
		</div>
	);
}

export { NumberField };
