"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import {
	RotateRight01Icon,
	RotateLeft01Icon,
} from "@hugeicons/core-free-icons";
import { useT } from "@/lib/i18n";
import { cn } from "@/utils/ui";
import { snapToStep } from "@/utils/math";

/**
 * AngleWheel — absolute-value ruler for signed, unbounded angle channels.
 *
 * The panorama pan/tilt/roll animation channels store signed absolute
 * degrees (e.g. `pan = 720°` for "two full clockwise turns", used as the
 * end key of a two-turn keyframe camera move). The shader takes the raw
 * value mod its physical period ("720° mod 360° = 0°" projected on the
 * sphere), so the *authored* value is what matters for keyframe
 * interpolation, not what a wrapped display would show.
 *
 * The control therefore renders a plain, continuous ruler:
 *
 *   ┌────────────────────────────────────────────────────────┐
 *   │  ⟲    ┊·│·│·│·│·│·│·│·▼·│·│·│·│·│·│·│·┊    ⟳          │
 *   │ −360     675  690  705  720  735  750  765     +360   │
 *   └────────────────────────────────────────────────────────┘
 *                              ▲
 *                     centre indicator = current value
 *
 * Labels are the raw signed angle (no wrapping, no turn count). The two
 * side buttons add or subtract one full turn (360° for pan/roll, 180° for
 * tilt — passed via `turnDegrees`) so a common "two-turn pan" is authored
 * with two clicks instead of a long drag.
 *
 * ── Drag with unlimited range ─────────────────────────────────────────────
 * A single pointer drag would otherwise cap at ~viewport-width degrees.
 * On pointerdown we request Pointer Lock and accumulate `event.movementX`
 * — the mouse can travel infinitely in one direction and a 5-turn pan is
 * a single gesture. Browsers without Pointer Lock (Safari on some iOS
 * builds, WebViews) fall back to clientX-delta tracking; the range there
 * is still fine for < 1-turn edits.
 */

interface AngleWheelProps {
	/** Raw signed angle in degrees. Unbounded. */
	value: number;
	/**
	 * Physical period of one full turn. `360` for pan/roll (a full spin
	 * around the yaw/roll axis), `180` for tilt (pole-to-pole). Drives
	 * the `⟲` / `⟳` quick-jump buttons and the default snap step.
	 */
	turnDegrees: number;
	/** Snap step for the raw value. Default 1°. */
	step?: number;
	/** Ruler density (px per degree). Default 1.5. */
	pixelsPerDegree?: number;
	/** Snap step when the modifier key is held. Default 15°. */
	snapDegrees?: number;
	disabled?: boolean;
	/** Colours the centre indicator with the primary token. */
	isKeyframedAtTime?: boolean;
	/** Dims the centre indicator when value == parameter default. */
	isDefault?: boolean;
	/**
	 * Live drag / wheel updates. Throttled to rAF; the callee should
	 * `previewElements` here, not commit.
	 */
	onPreview: (value: number) => void;
	/**
	 * Final value once the interaction ends. One `onCommit` per burst =
	 * one undo entry.
	 */
	onCommit: (value: number) => void;
	className?: string;
}

const WHEEL_COMMIT_DEBOUNCE_MS = 250;

/** Minor / mid tick spacings scaled to the ruler resolution. */
const MINOR_TICK_DEG = 5;
const MID_TICK_DEG = 15;
const MAJOR_TICK_DEG = 45;

interface DragState {
	pointerId: number;
	startClientX: number;
	startValue: number;
	accumValue: number;
	/** Cumulative sum of `movementX` while Pointer Lock is active. */
	accumDeltaPx: number;
	/** Flips to true on the first pointermove observed with the lock held.
	 *  That first event is discarded (browsers can send a huge one-shot
	 *  warp delta on lock entry), then subsequent events accumulate. */
	lockActive: boolean;
}

export function AngleWheel({
	value,
	turnDegrees,
	step = 1,
	pixelsPerDegree = 1.5,
	snapDegrees = 15,
	disabled = false,
	isKeyframedAtTime = false,
	isDefault = false,
	onPreview,
	onCommit,
	className,
}: AngleWheelProps) {
	const t = useT("common");
	const containerRef = useRef<HTMLDivElement>(null);
	const rulerRef = useRef<HTMLDivElement>(null);
	const dragRef = useRef<DragState | null>(null);
	const wheelStateRef = useRef<{
		accumValue: number;
		commitTimer: number | null;
	}>({ accumValue: value, commitTimer: null });
	const rafRef = useRef<number | null>(null);
	const pendingPreviewRef = useRef<number | null>(null);
	const [isDragging, setIsDragging] = useState(false);

	// Keep the wheel accumulator in sync with authoritative value updates
	// when nothing is mid-flight. During a burst the accumulator is the
	// authoritative source of "where the user is aiming", so we don't
	// overwrite it — otherwise keyframe playback would fight the user.
	useEffect(() => {
		if (
			wheelStateRef.current.commitTimer === null &&
			dragRef.current === null
		) {
			wheelStateRef.current.accumValue = value;
		}
	}, [value]);

	const schedulePreview = useCallback(
		(next: number) => {
			pendingPreviewRef.current = next;
			if (rafRef.current !== null) return;
			rafRef.current = requestAnimationFrame(() => {
				rafRef.current = null;
				const pending = pendingPreviewRef.current;
				pendingPreviewRef.current = null;
				if (pending !== null) onPreview(pending);
			});
		},
		[onPreview],
	);

	const applyStep = useCallback(
		(next: number, useSnap: boolean) => {
			if (useSnap) return snapToStep({ value: next, step: snapDegrees });
			return step > 0 ? snapToStep({ value: next, step }) : next;
		},
		[snapDegrees, step],
	);

	// ── Pointer drag with Pointer Lock ──────────────────────────────────
	// The lock request is asynchronous; we optimistically start tracking
	// clientX and switch to `movementX` once the lock resolves. `dragRef`
	// carries both counters so the two paths compose cleanly.
	const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
		if (disabled) return;
		if (event.button !== 0) return;
		const target = rulerRef.current ?? (event.currentTarget as HTMLElement);
		try {
			target.setPointerCapture(event.pointerId);
		} catch {
			// Some browsers reject pointer capture on already-locked elements;
			// safe to ignore.
		}
		dragRef.current = {
			pointerId: event.pointerId,
			startClientX: event.clientX,
			startValue: value,
			accumValue: value,
			accumDeltaPx: 0,
			lockActive: false,
		};
		setIsDragging(true);
		// Async: request Pointer Lock so the mouse can travel indefinitely
		// in one gesture. `document.pointerLockElement` is what
		// `onPointerMove` reads to decide which delta source to trust — the
		// resolved promise here is just fire-and-forget. Ignoring the
		// return value is intentional: some older engines return void.
		try {
			void (
				target as HTMLElement & {
					requestPointerLock?: () => Promise<void> | void;
				}
			).requestPointerLock?.();
		} catch {
			/* fall back to clientX path */
		}
	};

	const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag || drag.pointerId !== event.pointerId) return;
		const sensitivity = event.shiftKey ? 0.25 : event.altKey ? 4 : 1;

		const isLocked = document.pointerLockElement !== null;
		if (isLocked && !drag.lockActive) {
			// First movement post-lock. Two things to reconcile:
			//   1) Carry over the pre-lock fallback delta so the value
			//      doesn't snap back to startValue.
			//   2) Discard this event's `movementX` — some browsers deliver
			//      a one-shot warp-to-centre spike on lock entry.
			drag.lockActive = true;
			drag.accumDeltaPx = event.clientX - drag.startClientX;
			return;
		}

		let deltaPx: number;
		if (isLocked) {
			drag.accumDeltaPx += event.movementX;
			deltaPx = drag.accumDeltaPx;
		} else {
			deltaPx = event.clientX - drag.startClientX;
		}
		// One canonical formula for both paths: raw = startValue - dx/pxPerDeg.
		// Left drag (negative dx) grows the value; right drag shrinks it —
		// symmetric across zero.
		let next = drag.startValue + (-deltaPx * sensitivity) / pixelsPerDegree;
		next = applyStep(next, event.ctrlKey || event.metaKey);
		drag.accumValue = next;
		schedulePreview(next);
	};

	const finishDrag = (event: React.PointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag || drag.pointerId !== event.pointerId) return;
		const target = rulerRef.current ?? (event.currentTarget as HTMLElement);
		if (target.hasPointerCapture(event.pointerId)) {
			target.releasePointerCapture(event.pointerId);
		}
		if (document.pointerLockElement !== null) {
			try {
				document.exitPointerLock();
			} catch {
				/* ignore */
			}
		}
		const finalValue = drag.accumValue;
		dragRef.current = null;
		setIsDragging(false);
		// Flush any in-flight rAF preview so the committed frame equals
		// what the user sees on screen.
		if (rafRef.current !== null) {
			cancelAnimationFrame(rafRef.current);
			rafRef.current = null;
		}
		pendingPreviewRef.current = null;
		onPreview(finalValue);
		onCommit(finalValue);
	};

	// ── Wheel (mouse wheel / trackpad) ──────────────────────────────────
	// Wheel events aren't pointer-captured; use ref-based accumulation
	// with a trailing debounce so one scroll burst = one undo entry.
	useEffect(() => {
		const node = rulerRef.current;
		if (!node) return;
		const onWheel = (event: WheelEvent) => {
			if (disabled) return;
			event.preventDefault();
			const state = wheelStateRef.current;
			const pixelDelta =
				event.deltaMode === WheelEvent.DOM_DELTA_LINE
					? event.deltaY * 16
					: event.deltaMode === WheelEvent.DOM_DELTA_PAGE
						? event.deltaY * window.innerHeight
						: event.deltaY;
			const sensitivity = event.shiftKey ? 0.25 : event.altKey ? 4 : 1;
			// Prefer horizontal wheel when dominant (trackpad two-finger
			// horizontal scroll = ruler drag direction); otherwise vertical
			// wheel spins in the natural "spin the dial" direction.
			const dominant =
				Math.abs(event.deltaX) > Math.abs(event.deltaY)
					? -event.deltaX
					: -pixelDelta;
			const raw = state.accumValue + (dominant * sensitivity) / pixelsPerDegree;
			const next = applyStep(raw, event.ctrlKey || event.metaKey);
			state.accumValue = next;
			schedulePreview(next);
			if (state.commitTimer !== null) window.clearTimeout(state.commitTimer);
			state.commitTimer = window.setTimeout(() => {
				state.commitTimer = null;
				onCommit(state.accumValue);
			}, WHEEL_COMMIT_DEBOUNCE_MS);
		};
		// Non-passive: preventDefault stops the scroll bubbling to the
		// properties panel scroll container.
		node.addEventListener("wheel", onWheel, { passive: false });
		return () => node.removeEventListener("wheel", onWheel);
	}, [disabled, pixelsPerDegree, schedulePreview, applyStep, onCommit]);

	// Cleanup: cancel pending timers + release Pointer Lock on unmount.
	useEffect(() => {
		return () => {
			if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
			if (wheelStateRef.current.commitTimer !== null) {
				window.clearTimeout(wheelStateRef.current.commitTimer);
			}
			if (document.pointerLockElement !== null) {
				try {
					document.exitPointerLock();
				} catch {
					/* ignore */
				}
			}
		};
	}, []);

	// ── Ruler geometry ──────────────────────────────────────────────────
	const [viewportWidth, setViewportWidth] = useState(240);
	useEffect(() => {
		const node = rulerRef.current;
		if (!node) return;
		const measure = () => setViewportWidth(node.clientWidth);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, []);

	// Tick pattern: three stacked repeating gradients (minor / mid / major),
	// offset by `value * pxPerDeg` so the ruler scrolls under a fixed
	// centre indicator. Colours use `color-mix` on the theme token so the
	// hsl string in `--muted-foreground` composes correctly (a direct
	// `hsl(var(--muted-foreground) / n)` produces `hsl(hsl(…) / n)` which
	// is invalid and paints nothing — the "no ticks" symptom of v1).
	const tickBg = useMemo(() => {
		const minor = MINOR_TICK_DEG * pixelsPerDegree;
		const mid = MID_TICK_DEG * pixelsPerDegree;
		const major = MAJOR_TICK_DEG * pixelsPerDegree;
		const colour = (opacity: number) =>
			`color-mix(in srgb, var(--muted-foreground) ${Math.round(
				opacity * 100,
			)}%, transparent)`;
		const originX = viewportWidth / 2 - value * pixelsPerDegree;
		return {
			backgroundImage: [
				`repeating-linear-gradient(to right, ${colour(0.85)} 0 1px, transparent 1px ${major}px)`,
				`repeating-linear-gradient(to right, ${colour(0.55)} 0 1px, transparent 1px ${mid}px)`,
				`repeating-linear-gradient(to right, ${colour(0.35)} 0 1px, transparent 1px ${minor}px)`,
			].join(", "),
			backgroundSize: [
				`${major}px 14px`,
				`${mid}px 9px`,
				`${minor}px 5px`,
			].join(", "),
			backgroundRepeat: "repeat-x",
			backgroundPosition: [
				`${originX}px bottom`,
				`${originX}px bottom`,
				`${originX}px bottom`,
			].join(", "),
		} as React.CSSProperties;
	}, [pixelsPerDegree, viewportWidth, value]);

	// Labels — raw signed angles (NOT wrapped) at every 45° so a value of
	// 720° reads "705 720 735" and a value of −540° reads "−555 −540 −525".
	// Anchoring off `value` (not a wrap) means labels scroll monotonically
	// with the raw channel value; no jumps at ±180 boundaries.
	const labels = useMemo(() => {
		const halfWindow = viewportWidth / 2 / pixelsPerDegree;
		const first =
			Math.ceil((value - halfWindow) / MAJOR_TICK_DEG) * MAJOR_TICK_DEG;
		const last =
			Math.floor((value + halfWindow) / MAJOR_TICK_DEG) * MAJOR_TICK_DEG;
		const out: { deg: number; leftPx: number }[] = [];
		for (let deg = first; deg <= last; deg += MAJOR_TICK_DEG) {
			out.push({
				deg,
				leftPx: viewportWidth / 2 + (deg - value) * pixelsPerDegree,
			});
		}
		return out;
	}, [value, viewportWidth, pixelsPerDegree]);

	const indicatorColor = disabled
		? "color-mix(in srgb, var(--muted-foreground) 40%, transparent)"
		: isKeyframedAtTime
			? "var(--primary)"
			: isDefault
				? "var(--muted-foreground)"
				: "var(--foreground)";

	const jumpTurn = (direction: 1 | -1) => {
		if (disabled) return;
		const next = value + direction * turnDegrees;
		onPreview(next);
		onCommit(next);
	};

	return (
		<div
			ref={containerRef}
			data-disabled={disabled || undefined}
			data-dragging={isDragging || undefined}
			className={cn(
				"relative flex h-9 w-full items-stretch",
				"rounded-md border border-border bg-background",
				disabled && "opacity-50",
				className,
			)}
		>
			{/* Quick-jump: minus one full turn */}
			<button
				type="button"
				disabled={disabled}
				aria-label={t("ui.angle_wheel.subtract_turn", { degrees: turnDegrees })}
				title={`−${turnDegrees}°`}
				onClick={() => jumpTurn(-1)}
				className={cn(
					"flex w-7 shrink-0 items-center justify-center rounded-l-md",
					"text-muted-foreground hover:bg-accent hover:text-foreground",
					"disabled:pointer-events-none disabled:opacity-50",
					"border-r border-border/50",
				)}
			>
				<HugeiconsIcon icon={RotateLeft01Icon} className="size-3.5" />
			</button>

			{/* Ruler viewport — pointer/wheel input target. Absolutely-positioned
			    tick layer + label layer inside; a fade mask on the edges hints
			    that the ruler continues beyond the visible window. */}
			<div
				ref={rulerRef}
				role="slider"
				aria-label={t("ui.angle_wheel.angle")}
				aria-valuenow={Math.round(value)}
				tabIndex={disabled ? -1 : 0}
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={finishDrag}
				onPointerCancel={finishDrag}
				onKeyDown={(event) => {
					if (disabled) return;
					const stride = event.shiftKey
						? snapDegrees
						: event.altKey
							? Math.max(step, 1) * 10
							: Math.max(step, 1);
					let delta = 0;
					if (event.key === "ArrowLeft") delta = -stride;
					else if (event.key === "ArrowRight") delta = stride;
					else if (event.key === "PageUp") delta = stride * 10;
					else if (event.key === "PageDown") delta = -stride * 10;
					else return;
					event.preventDefault();
					const next = value + delta;
					onPreview(next);
					onCommit(next);
				}}
				className={cn(
					"relative min-w-0 flex-1 select-none touch-none overflow-hidden",
					"[--wheel-mask:linear-gradient(to_right,transparent,black_12%,black_88%,transparent)]",
					disabled ? "cursor-not-allowed" : "cursor-ew-resize",
				)}
				style={{
					WebkitMaskImage: "var(--wheel-mask)",
					maskImage: "var(--wheel-mask)",
				}}
			>
				<div aria-hidden className="absolute inset-0" style={tickBg} />
				{labels.map((label) => (
					<span
						key={label.deg}
						aria-hidden
						className="absolute top-0.5 -translate-x-1/2 text-[10px] tabular-nums text-muted-foreground"
						style={{ left: label.leftPx }}
					>
						{Math.round(label.deg)}
					</span>
				))}
				{/* Centre indicator: vertical line + top triangle. Sits above
				    ticks and labels; pointer-events off so drag hits the ruler. */}
				<div
					aria-hidden
					className="pointer-events-none absolute inset-y-1 left-1/2 w-px -translate-x-1/2"
					style={{ backgroundColor: indicatorColor }}
				/>
				<div
					aria-hidden
					className="pointer-events-none absolute left-1/2 top-0 h-0 w-0 -translate-x-1/2"
					style={{
						borderLeft: "4px solid transparent",
						borderRight: "4px solid transparent",
						borderTop: `5px solid ${indicatorColor}`,
					}}
				/>
			</div>

			{/* Quick-jump: plus one full turn */}
			<button
				type="button"
				disabled={disabled}
				aria-label={t("ui.angle_wheel.add_turn", { degrees: turnDegrees })}
				title={`+${turnDegrees}°`}
				onClick={() => jumpTurn(1)}
				className={cn(
					"flex w-7 shrink-0 items-center justify-center rounded-r-md",
					"text-muted-foreground hover:bg-accent hover:text-foreground",
					"disabled:pointer-events-none disabled:opacity-50",
					"border-l border-border/50",
				)}
			>
				<HugeiconsIcon icon={RotateRight01Icon} className="size-3.5" />
			</button>
		</div>
	);
}
