"use client";

import {
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import {
	usePluginHost,
	usePropertyDraft,
	formatNumberForDisplay,
	getFractionDigitsForStep,
	snapToStep,
	useIsPlaying,
} from "@rimecut/api";
import { clampSphereCamera, sphereCameraMetrics } from "rimecut-wasm";
import type { MovementRange, PluginPropertyTab } from "@rimecut/api";
import { getOnlinePanoramaCalibration } from "@rimecut/panorama-contract";
import type { PanoramaMode, PanoramaPreset } from "./constants";
import {
	DEFAULT_PANORAMA_MODE,
	PANORAMA_MODE_DEFAULTS,
	PANORAMA_MODE_OPTIONS,
	PANORAMA_PRESETS,
} from "./constants";
import { PanoramaOnlineCalibrationSection } from "./online-calibration-panel";
import {
	canSelectStitchMode,
	getAvailableStitchModes,
	resolveSelectableStitchMode,
} from "./stitch-mode-availability";
import {
	getStitchModeLabel,
	getStitchProviderForMode,
} from "./stitch-providers";

type PanoramaElement = {
	id: string;
	params: Record<string, unknown>;
	animations?: Record<string, unknown>;
	movements?: readonly MovementRange[];
	startTime: number;
	duration: number;
};

function getMode(element: { params: Record<string, unknown> }): PanoramaMode {
	const mode = element.params["panorama.mode"] ?? DEFAULT_PANORAMA_MODE;
	if (mode !== "little-planet" && mode !== "erp" && mode !== "avm")
		throw new Error("Unsupported panorama camera");
	return mode;
}

function useResolvedMode(element: PanoramaElement): PanoramaMode {
	const { editor } = usePluginHost();
	const subscribe = useCallback(
		(listener: () => void) => {
			const offUpdate = editor.playback.onUpdate(listener);
			const offSeek = editor.playback.onSeek(listener);
			const offTimeline = editor.timeline.subscribe(listener);
			return () => {
				offUpdate();
				offSeek();
				offTimeline();
			};
		},
		[editor.playback, editor.timeline],
	);
	const snapshot = useCallback(() => {
		const localTime = editor.animation.getElementLocalTime({
			timelineTime: editor.playback.getCurrentTime(),
			elementStartTime: element.startTime,
			elementDuration: element.duration,
		});
		const mode = editor.animation.resolveDiscreteValueAtTime({
			movements: element.movements,
			propertyPath: "panorama.mode",
			localTime,
			fallbackValue: getMode(element),
		});
		if (mode !== "little-planet" && mode !== "erp" && mode !== "avm")
			throw new Error("Unsupported movement panorama mode");
		return mode;
	}, [editor.animation, editor.playback, element]);
	return useSyncExternalStore(subscribe, snapshot, snapshot);
}

function getNum(
	element: { params: Record<string, unknown> },
	key: string,
	fallback: number,
): number {
	const v = element.params[key];
	return typeof v === "number" ? v : fallback;
}

/**
 * Playhead-reactive read of a single panorama animation channel.
 *
 * Subscribes to `playback.onUpdate` + `onSeek` directly, but short-circuits
 * the returned state object when nothing observable to the caller changed.
 * React's `setState` uses `Object.is`, so returning the previous state
 * reference from the reducer skips the re-render entirely — during playback
 * the 4 sliders whose channel value did NOT move this rAF pay zero React
 * cost (no reconciliation, no `useLayoutEffect` inside `NumberField`, no
 * Radix `Slider` value re-diff).
 *
 * `kfAtTime` (identity of the keyframe at the exact time) is collapsed to
 * its id — object identity would defeat the short-circuit while the id
 * carries all the information the caller needs to render the KeyframeToggle.
 */
interface ResolvedChannelState {
	value: number;
	isWithinRange: boolean;
	hasKf: boolean;
	kfId: string | null;
}

interface ResolvedChannelResult extends ResolvedChannelState {
	/**
	 * Latest playhead + local time. Kept out of the equality-checked state so
	 * changing timestamps do not defeat the render short-circuit; callers use
	 * these via the returned object at commit time (button click, keyframe
	 * toggle) but MUST NOT include them in derived render output.
	 */
	playheadTime: number;
	localTime: number;
}

function usePanoramaResolvedValue({
	element,
	paramKey,
	fallback,
}: {
	element: PanoramaElement;
	paramKey: string;
	fallback: number;
}): ResolvedChannelResult {
	const { editor } = usePluginHost();

	interface Sample extends ResolvedChannelState {
		playheadTime: number;
		localTime: number;
	}
	const compute = useCallback(
		(timelineTime: number): Sample => {
			const localTime = editor.animation.getElementLocalTime({
				timelineTime,
				elementStartTime: element.startTime,
				elementDuration: element.duration,
			});
			const resolvedValue = editor.animation.resolveValueAtTime({
				movements: element.movements,
				animations: element.animations,
				propertyPath: paramKey,
				localTime,
				fallbackValue: fallback,
			});
			const override = editor.timeline.getPanoramaPreviewOverride({
				elementId: element.id,
			});
			const axis = paramKey.startsWith("panorama.")
				? paramKey.slice("panorama.".length)
				: "";
			const value =
				axis in (override ?? {}) &&
				typeof override?.[
					axis as "pan" | "tilt" | "roll" | "fov" | "distortion"
				] === "number"
					? (override?.[
							axis as "pan" | "tilt" | "roll" | "fov" | "distortion"
						] ?? resolvedValue)
					: resolvedValue;
			const isWithinRange =
				timelineTime >= element.startTime &&
				timelineTime <= element.startTime + element.duration;
			const hasKf = editor.animation.hasKeyframesForPath({
				animations: element.animations,
				propertyPath: paramKey,
			});
			const kfAtTime = isWithinRange
				? editor.animation.getKeyframeAtTime({
						animations: element.animations,
						propertyPath: paramKey,
						time: localTime,
					})
				: null;
			return {
				value,
				isWithinRange,
				hasKf,
				kfId: kfAtTime?.id ?? null,
				playheadTime: timelineTime,
				localTime,
			};
		},
		[
			editor.animation,
			editor.timeline.getPanoramaPreviewOverride,
			element.animations,
			element.movements,
			element.id,
			element.startTime,
			element.duration,
			paramKey,
			fallback,
		],
	);

	// Subscribe only to visible value changes; read current props synchronously
	// so switching from ERP cannot combine the new mode with the previous HFOV.
	const [, setState] = useState<ResolvedChannelState>(() =>
		compute(editor.playback.getCurrentTime()),
	);

	useEffect(() => {
		const onTick = (t: number) => {
			const next = compute(t);
			setState((prev) => {
				if (
					prev.value === next.value &&
					prev.isWithinRange === next.isWithinRange &&
					prev.hasKf === next.hasKf &&
					prev.kfId === next.kfId
				) {
					return prev;
				}
				return {
					value: next.value,
					isWithinRange: next.isWithinRange,
					hasKf: next.hasKf,
					kfId: next.kfId,
				};
			});
		};
		onTick(editor.playback.getCurrentTime());
		const offTimeline = editor.timeline.subscribe(() =>
			onTick(editor.playback.getCurrentTime()),
		);
		const off1 = editor.playback.onUpdate(onTick);
		const off2 = editor.playback.onSeek(onTick);
		return () => {
			offTimeline();
			off1();
			off2();
		};
	}, [editor.playback, editor.timeline, compute]);

	return compute(editor.playback.getCurrentTime());
}

interface PanoramaGesture {
	token: string;
	capturedTime: number;
	keyframeId?: string;
}

function createPanoramaGestureToken(): string {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function")
		return crypto.randomUUID();
	return `panorama-gesture-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Owns one parameter channel's preview → commit gesture.
 *
 * The panorama panel used to preview through `previewElements` and commit
 * through a separate intent, which left the legacy whole-params overlay
 * behind forever: it shadowed later canonical commits (reset, projection
 * switch, canvas drags) and made the next quick-jump read a stale value.
 * This pairs the update with a semantic `property-value` intent instead and
 * commits through `commitPreview`, exactly like the built-in property panel.
 *
 * `capturedTime` and `keyframeId` freeze on the first preview so re-renders
 * cannot retarget the write. The update is intentionally partial — the host
 * merges it over the canonical gesture baseline, so one axis can never
 * resurrect stale sibling params.
 */
function usePanoramaParamGesture({
	elementId,
	trackId,
	paramKey,
}: {
	elementId: string;
	trackId: string;
	paramKey: string;
}) {
	const { editor } = usePluginHost();
	const gestureRef = useRef<PanoramaGesture | null>(null);
	const editorRef = useRef(editor);
	editorRef.current = editor;

	const cancel = useCallback(() => {
		if (gestureRef.current === null) return;
		gestureRef.current = null;
		editorRef.current.timeline.discardPreviewForElement({ elementId });
	}, [elementId]);

	// Drop an abandoned gesture when the field switches element/channel or
	// unmounts; a preview must never outlive its control.
	// biome-ignore lint/correctness/useExhaustiveDependencies: changing the target identity cancels its previous draft.
	useEffect(() => {
		return () => cancel();
	}, [cancel, elementId, trackId, paramKey]);

	const preview = useCallback(
		(value: number, keyframeId?: string | null) => {
			let gesture = gestureRef.current;
			if (gesture === null) {
				// Clear overlays from an abandoned/legacy preview on this
				// element before the paired edit so it cannot shadow the
				// gesture's commit. Other elements' previews stay untouched.
				editor.timeline.discardPreviewForElement({ elementId });
				gesture = {
					token: createPanoramaGestureToken(),
					capturedTime: editor.playback.getCurrentTime(),
					...(keyframeId ? { keyframeId } : {}),
				};
				gestureRef.current = gesture;
			}
			editor.timeline.previewAnimationIntents({
				updates: [
					{
						trackId,
						elementId,
						updates: { params: { [paramKey]: value } },
					},
				],
				intents: [
					{
						kind: "animation",
						action: "property-value",
						trackId,
						elementId,
						propertyPath: paramKey,
						capturedTime: gesture.capturedTime,
						precision: "continuous",
						value,
						...(gesture.keyframeId ? { keyframeId: gesture.keyframeId } : {}),
						gestureToken: gesture.token,
					},
				],
			});
		},
		[editor, elementId, trackId, paramKey],
	);

	const commit = useCallback(
		async (value: number, keyframeId?: string | null) => {
			try {
				preview(value, keyframeId);
			} catch (error) {
				cancel();
				throw error;
			}
			gestureRef.current = null;
			editor.timeline.clearPanoramaPreviewOverride({ elementId });
			// `commitPreview` consumes this gesture's overlays/intents up front
			// and self-cleans on rejection. Do not discard here: a stale failure
			// must not wipe a newer gesture on the same element.
			await editor.timeline.commitPreview();
		},
		[cancel, editor, elementId, preview],
	);

	return {
		preview,
		commit,
		cancel,
		get isActive() {
			return gestureRef.current !== null;
		},
	};
}

function PanoramaSliderField({
	element,
	trackId,
	paramKey,
	label,
	min,
	max,
	scaleMin = min,
	scaleMax = max,
	step,
	suffix,
	onZoom,
}: {
	element: PanoramaElement;
	trackId: string;
	paramKey: string;
	label: string;
	min: number;
	max: number;
	scaleMin?: number;
	scaleMax?: number;
	step: number;
	suffix?: string;
	onZoom?: (delta: number) => void;
}) {
	const { editor, ui, t } = usePluginHost();
	const { SectionField, NumberField, Slider, KeyframeToggle } = ui;

	const mode = getMode(element);
	const preset = element.params["panorama.preset"];
	const presetDefaults =
		typeof preset === "string" && Object.hasOwn(PANORAMA_PRESETS, preset)
			? PANORAMA_PRESETS[preset as PanoramaPreset]
			: undefined;
	const defaults =
		presetDefaults?.mode === mode
			? presetDefaults
			: PANORAMA_MODE_DEFAULTS[mode];
	const shortKey = paramKey.replace("panorama.", "") as keyof typeof defaults;
	const defaultValue =
		typeof defaults[shortKey] === "number" ? defaults[shortKey] : 0;
	const width = max - min;
	const fractionDigits = Math.max(
		getFractionDigitsForStep(step),
		width > 1e-9 ? Math.min(6, Math.ceil(-Math.log10(width)) + 1) : 0,
	);
	const effectiveStep = Math.min(step, 10 ** -fractionDigits);
	const pendingRef = useRef(0);
	const commitAttemptRef = useRef(0);

	// Each slider owns its own playhead subscription but short-circuits its
	// setState when nothing observable changed. During playback of a `pan`
	// keyframe animation the tilt/roll/fov/distortion sliders re-render zero
	// times per rAF — React uses `Object.is` on the returned state object,
	// so identity equality skips reconciliation entirely.
	const resolved = usePanoramaResolvedValue({
		element,
		paramKey,
		fallback: getNum(element, paramKey, defaults[shortKey] as number),
	});
	const { value: resolvedValue, localTime, isWithinRange, kfId } = resolved;
	// Panorama-view authoring is locked during playback; values follow the
	// animation channels. Camera-move keyframes belong in dedicated flows
	// (motion presets / AI generation), not manual tweaks against a rolling
	// transport.
	const isLocked =
		useIsPlaying() ||
		width <= 1e-9 ||
		(element.movements?.some((range) =>
			Object.hasOwn(range.channels, paramKey),
		) ??
			false);
	const isKeyframedAtTime = kfId !== null;
	const gesture = usePanoramaParamGesture({
		elementId: element.id,
		trackId,
		paramKey,
	});

	// ── Value display ───────────────────────────────────────────────────
	const displayValue = resolvedValue;
	const [sliderValue, setSliderValue] = useState<number | null>(null);
	const shownValue = sliderValue ?? displayValue;

	// Keep the intended value on screen until the Session commit has landed;
	// clearing immediately after the async write makes reset and repeated
	// ±turn clicks read the previous canonical value.
	useEffect(() => {
		if (sliderValue !== null && Object.is(resolvedValue, sliderValue))
			setSliderValue(null);
	}, [resolvedValue, sliderValue]);

	// Projection/preset switches replace the camera params; local drafts from
	// the previous camera must not linger over the new defaults, and a commit
	// still in flight from the previous camera must not clear the new state.
	// biome-ignore lint/correctness/useExhaustiveDependencies: camera identity changes invalidate a local draft.
	useEffect(() => {
		commitAttemptRef.current += 1;
		setSliderValue(null);
	}, [element.id, mode, preset]);

	const commit = (nextValue: number) => {
		if (isLocked) return;
		// Focus + blur without an edit must not mint a keyframe/history entry.
		// A pending local value means an earlier commit has not landed yet, so
		// the canonical read is not authoritative.
		if (
			!gesture.isActive &&
			sliderValue === null &&
			Object.is(nextValue, resolvedValue)
		) {
			pendingRef.current = nextValue;
			return;
		}
		nextValue = Math.max(min, Math.min(max, nextValue));
		if (paramKey === "panorama.fov" || paramKey === "panorama.distortion")
			editor.timeline.resetPanoramaZoomCurve({ elementId: element.id });
		const attempt = ++commitAttemptRef.current;
		pendingRef.current = nextValue;
		setSliderValue(nextValue);
		void gesture
			.commit(nextValue, kfId)
			.then(() => {
				// Release only if this is still the newest attempt. Outside the
				// element range a property-value write updates the base while
				// the resolved channel can hold a keyframe value, so equality
				// alone would strand the pending display forever.
				if (commitAttemptRef.current === attempt) setSliderValue(null);
			})
			.catch((error) => {
				if (commitAttemptRef.current === attempt) setSliderValue(null);
				console.error("Panorama property commit failed:", error);
			});
	};

	const preview = (nextValue: number) => {
		if (isLocked) return;
		const clamped = Math.max(
			min,
			Math.min(max, snapToStep(nextValue, effectiveStep)),
		);
		if (paramKey === "panorama.fov" || paramKey === "panorama.distortion")
			editor.timeline.resetPanoramaZoomCurve({ elementId: element.id });
		pendingRef.current = clamped;
		setSliderValue(clamped);
		gesture.preview(clamped, kfId);
	};

	const toggleKeyframe = () => {
		if (!isWithinRange || isLocked) return;
		if (kfId !== null) {
			editor.timeline.removeKeyframes({
				keyframes: [
					{
						trackId,
						elementId: element.id,
						propertyPath: paramKey,
						keyframeId: kfId,
					},
				],
			});
		} else {
			editor.timeline.upsertKeyframes({
				keyframes: [
					{
						trackId,
						elementId: element.id,
						propertyPath: paramKey,
						time: localTime,
						value: resolvedValue,
					},
				],
			});
		}
	};

	const draft = usePropertyDraft({
		displayValue: formatNumberForDisplay({ value: shownValue, fractionDigits }),
		parse: (input) => {
			const parsed = Number.parseFloat(input);
			if (Number.isNaN(parsed)) return null;
			return Math.min(max, Math.max(min, snapToStep(parsed, effectiveStep)));
		},
		onPreview: preview,
		onCommit: () => commit(pendingRef.current),
	});

	return (
		<SectionField
			label={label}
			beforeLabel={
				<KeyframeToggle
					isActive={isKeyframedAtTime}
					isDisabled={!isWithinRange || isLocked}
					title={t("plugin.panorama.toggle_keyframe", { label })}
					onToggle={toggleKeyframe}
				/>
			}
		>
			<div className="flex flex-col gap-1.5">
				<NumberField
					value={draft.displayValue}
					suffix={suffix}
					scrubClamp={{ min, max }}
					disabled={isLocked}
					onFocus={() => {
						pendingRef.current = shownValue;
						draft.onFocus();
					}}
					onChange={draft.onChange}
					onBlur={draft.onBlur}
					onReset={() => commit(defaultValue)}
					isDefault={resolvedValue === defaultValue}
				/>
				{onZoom && (
					<div className="flex justify-between">
						<button
							type="button"
							aria-label={t("plugin.panorama.zoom_in")}
							disabled={isLocked}
							onClick={() => onZoom(-0.05)}
						>
							−
						</button>
						<button
							type="button"
							aria-label={t("plugin.panorama.zoom_out")}
							disabled={isLocked}
							onClick={() => onZoom(0.05)}
						>
							+
						</button>
					</div>
				)}
				<div data-testid={`panorama-${shortKey}-slider`}>
					<Slider
						min={scaleMin}
						max={scaleMax}
						step={effectiveStep}
						value={[Math.max(scaleMin, Math.min(scaleMax, shownValue))]}
						disabled={isLocked}
						onValueChange={([v]) => preview(v)}
						onValueCommit={([v]) => {
							if (typeof v === "number") {
								commit(
									Math.max(min, Math.min(max, snapToStep(v, effectiveStep))),
								);
							}
						}}
					/>
					{/* Separate availability rail: never renormalize the blue value bar. */}
					{(scaleMin !== min || scaleMax !== max) && (
						<div
							aria-hidden="true"
							className="relative mt-1 h-0.5 overflow-hidden rounded bg-muted-foreground/20"
						>
							{width > 1e-9 && (
								<span
									className="absolute h-full bg-muted-foreground/60"
									style={{
										left: `${Math.max(0, Math.min(100, (100 * (min - scaleMin)) / (scaleMax - scaleMin)))}%`,
										right: `${Math.max(0, Math.min(100, (100 * (scaleMax - max)) / (scaleMax - scaleMin)))}%`,
									}}
								/>
							)}
						</div>
					)}
				</div>
			</div>
		</SectionField>
	);
}

/**
 * Unbounded-angle property field for panorama pan/tilt/roll.
 *
 * The field passes the raw signed angle through verbatim: keyframe
 * interpolation between `pan = 0°` and `pan = 720°` produces a clean
 * two-turn camera move, and the WGSL projection math + ambisonic pose
 * take the value mod its physical period (`pan = -360°` renders identically
 * to `pan = 0°`, but as an animation endpoint it means "one full CCW
 * turn"). The ruler shows absolute signed degrees so the user reads
 * exactly what's stored on the channel — no wrap, no turn counter.
 *
 * `turnDegrees` is the physical period used by the ±one-turn quick-jump
 * buttons flanking the ruler: 360 for pan/roll, 180 for tilt.
 */
function PanoramaAngleField({
	element,
	trackId,
	paramKey,
	label,
	turnDegrees,
	step,
	suffix,
}: {
	element: PanoramaElement;
	trackId: string;
	paramKey: string;
	label: string;
	turnDegrees: number;
	step: number;
	suffix?: string;
}) {
	const { editor, ui, t } = usePluginHost();
	const { SectionField, NumberField, AngleWheel, KeyframeToggle } = ui;

	const mode = getMode(element);
	const defaults = PANORAMA_MODE_DEFAULTS[mode];
	const shortKey = paramKey.replace("panorama.", "") as keyof typeof defaults;
	const defaultValue =
		typeof defaults[shortKey] === "number" ? defaults[shortKey] : 0;
	const numericStep = Math.min(step, 0.001);
	const fractionDigits = getFractionDigitsForStep(numericStep);
	const pendingRef = useRef(0);
	const commitAttemptRef = useRef(0);

	const resolved = usePanoramaResolvedValue({
		element,
		paramKey,
		fallback: getNum(element, paramKey, defaults[shortKey] as number),
	});
	const { value: resolvedValue, localTime, isWithinRange, kfId } = resolved;
	const isLocked = useIsPlaying();
	const isKeyframedAtTime = kfId !== null;
	const preset = element.params["panorama.preset"];
	const gesture = usePanoramaParamGesture({
		elementId: element.id,
		trackId,
		paramKey,
	});

	const [wheelValue, setWheelValue] = useState<number | null>(null);
	const shownValue = wheelValue ?? resolvedValue;

	useEffect(() => {
		if (wheelValue !== null && Object.is(resolvedValue, wheelValue))
			setWheelValue(null);
	}, [resolvedValue, wheelValue]);

	// Projection/preset switches replace the camera params; a commit still in
	// flight from the previous camera must not clear the new local state.
	// biome-ignore lint/correctness/useExhaustiveDependencies: camera identity changes invalidate a local draft.
	useEffect(() => {
		commitAttemptRef.current += 1;
		setWheelValue(null);
	}, [element.id, mode, preset]);

	const commit = (nextValue: number) => {
		// Focus + blur without an edit must not mint a keyframe/history entry.
		// A pending local value means an earlier commit has not landed yet, so
		// the canonical read is not authoritative.
		if (
			!gesture.isActive &&
			wheelValue === null &&
			Object.is(nextValue, resolvedValue)
		) {
			pendingRef.current = nextValue;
			return;
		}
		const attempt = ++commitAttemptRef.current;
		pendingRef.current = nextValue;
		setWheelValue(nextValue);
		void gesture
			.commit(nextValue, kfId)
			.then(() => {
				if (commitAttemptRef.current === attempt) setWheelValue(null);
			})
			.catch((error) => {
				if (commitAttemptRef.current === attempt) setWheelValue(null);
				console.error("Panorama property commit failed:", error);
			});
	};

	const preview = (nextValue: number, increment = step) => {
		// Step-snap only; no clamp, since a two-turn camera move needs to
		// pass through 720° cleanly.
		const snapped =
			increment > 0 ? snapToStep(nextValue, increment) : nextValue;
		pendingRef.current = snapped;
		setWheelValue(snapped);
		gesture.preview(snapped, kfId);
	};

	const toggleKeyframe = () => {
		if (!isWithinRange) return;
		if (kfId !== null) {
			editor.timeline.removeKeyframes({
				keyframes: [
					{
						trackId,
						elementId: element.id,
						propertyPath: paramKey,
						keyframeId: kfId,
					},
				],
			});
		} else {
			editor.timeline.upsertKeyframes({
				keyframes: [
					{
						trackId,
						elementId: element.id,
						propertyPath: paramKey,
						time: localTime,
						value: resolvedValue,
					},
				],
			});
		}
	};

	const draft = usePropertyDraft({
		displayValue: formatNumberForDisplay({ value: shownValue, fractionDigits }),
		parse: (input) => {
			const parsed = Number.parseFloat(input);
			if (Number.isNaN(parsed)) return null;
			return numericStep > 0 ? snapToStep(parsed, numericStep) : parsed;
		},
		onPreview: (value) => preview(value, numericStep),
		onCommit: () => commit(pendingRef.current),
	});

	return (
		<SectionField
			label={label}
			beforeLabel={
				<KeyframeToggle
					isActive={isKeyframedAtTime}
					isDisabled={!isWithinRange || isLocked}
					title={t("plugin.panorama.toggle_keyframe", { label })}
					onToggle={toggleKeyframe}
				/>
			}
		>
			<div className="flex items-center gap-2">
				{/* Fixed-width numeric on the left. Sized for "-9999°" (four
				    digits + sign + degree suffix) so multi-turn values like
				    -720°, 1080° stay one line. `min-w-0 flex-1` on the wheel
				    lets it shrink into the remaining space. */}
				<div className="w-24 shrink-0">
					<NumberField
						value={draft.displayValue}
						suffix={suffix}
						disabled={isLocked}
						onFocus={() => {
							pendingRef.current = shownValue;
							draft.onFocus();
						}}
						onChange={draft.onChange}
						onBlur={draft.onBlur}
						onReset={() => commit(defaultValue)}
						isDefault={resolvedValue === defaultValue}
						onScrub={draft.scrubTo}
						onScrubEnd={draft.commitScrub}
					/>
				</div>
				<div className="min-w-0 flex-1">
					<AngleWheel
						value={shownValue}
						turnDegrees={turnDegrees}
						step={step}
						disabled={isLocked}
						isKeyframedAtTime={isKeyframedAtTime}
						isDefault={resolvedValue === defaults[shortKey]}
						onPreview={preview}
						onCommit={commit}
					/>
				</div>
			</div>
		</SectionField>
	);
}

function PanoramaTabContent({
	element,
	trackId,
	mediaAsset,
}: {
	element: PanoramaElement;
	trackId: string;
	mediaAsset: Record<string, unknown> | undefined;
}) {
	const { editor, ui, t } = usePluginHost();
	const {
		Section,
		SectionHeader,
		SectionTitle,
		SectionContent,
		SectionFields,
		SectionField,
		Select,
		SelectTrigger,
		SelectValue,
		SelectContent,
		SelectItem,
		Switch,
	} = ui;

	const mode = useResolvedMode(element);
	const defaults = PANORAMA_MODE_DEFAULTS[mode];
	const mediaId =
		typeof mediaAsset?.id === "string" ? mediaAsset.id : undefined;
	const hasOnlineCalibration =
		getOnlinePanoramaCalibration(mediaAsset ?? {}) !== undefined;

	// Resolve authored H/e through the same animation and movement evaluator
	// as rendering. Internal V and reachable field limits follow those values.
	const fov = usePanoramaResolvedValue({
		element,
		paramKey: "panorama.fov",
		fallback: getNum(element, "panorama.fov", defaults.fov),
	}).value;
	const distortion = usePanoramaResolvedValue({
		element,
		paramKey: "panorama.distortion",
		fallback: getNum(element, "panorama.distortion", defaults.distortion),
	}).value;
	const aspect = useSyncExternalStore(
		editor.project.subscribe,
		editor.project.getOutputAspect,
		editor.project.getOutputAspect,
	);
	const [metricFov, metricDistortion] =
		mode === "little-planet" &&
		Number.isFinite(fov) &&
		Number.isFinite(distortion)
			? clampSphereCamera(fov, distortion)
			: [fov, distortion];
	const metrics =
		mode === "little-planet"
			? sphereCameraMetrics(metricFov, metricDistortion, aspect)
			: undefined;

	// Panorama tab is fully read-only during playback. Every control here
	// (view params, projection, stitch, debug view) writes into element
	// state that the running renderer reads every frame — mid-play mutations
	// couple to the moving playhead in ways that make keyframe timing
	// unpredictable. During playback the animation channels drive the values;
	// authoring belongs to the paused state or dedicated flows (motion
	// presets / AI-generated camera moves).
	const isLocked = useIsPlaying();
	const zoomOwnedByMovement =
		element.movements?.some(
			(range) =>
				Object.hasOwn(range.channels, "panorama.fov") ||
				Object.hasOwn(range.channels, "panorama.distortion"),
		) ?? false;
	const zoomCamera = (delta: number) => {
		if (isLocked || zoomOwnedByMovement || mode !== "little-planet") return;
		const next = editor.timeline.zoomPanoramaCamera({
			elementId: element.id,
			fov: metricFov,
			distortion: metricDistortion,
			delta,
			capturedTime: editor.playback.getCurrentTime(),
		});
		const capturedTime = editor.playback.getCurrentTime();
		editor.timeline.setTimelinePropertyValues({
			values: [
				{
					trackId,
					elementId: element.id,
					propertyPath: "panorama.fov",
					value: next.fov,
					capturedTime,
					precision: "continuous",
				},
				{
					trackId,
					elementId: element.id,
					propertyPath: "panorama.distortion",
					value: next.distortion,
					capturedTime,
					precision: "continuous",
				},
			],
		});
	};

	// Static params (projection/stitch/provider/audio) are not part of a
	// keyframe gesture, but a leftover preview overlay would still shadow the
	// canonical write in the render tree. Drop transient previews first; the
	// legacy `previewElements` path has no commit to clear it otherwise.
	const commitParams = (params: Record<string, unknown>, label: string) => {
		editor.timeline.discardPreviewForElement({ elementId: element.id });
		try {
			const pending = editor.timeline.updateElements({
				updates: [
					{
						trackId,
						elementId: element.id,
						patch: { params },
					},
				],
			}) as unknown as Promise<void> | undefined;
			if (pending)
				void pending.catch((error) => console.error(`${label} failed:`, error));
		} catch (error) {
			console.error(`${label} failed:`, error);
		}
	};

	const applyStaticParams = (patch: Record<string, unknown>) => {
		commitParams({ ...element.params, ...patch }, "Panorama parameter update");
	};

	const onModeChange = (nextMode: string) => {
		editor.timeline.resetPanoramaZoomCurve({ elementId: element.id });
		const nextDefaults = PANORAMA_PRESETS[nextMode as PanoramaPreset];
		if (!nextDefaults) return;
		// A projection change replaces the whole camera. Any transient camera
		// preview (panel or canvas gesture) must be dropped before the new
		// defaults become canonical, otherwise the stale override wins.
		editor.timeline.clearPanoramaPreviewOverride({ elementId: element.id });
		commitParams(
			{
				...element.params,
				"panorama.mode": nextDefaults.mode,
				"panorama.preset": nextMode,
				"panorama.fov": nextDefaults.fov,
				"panorama.avmDistance": nextDefaults.avmDistance,
				"panorama.distortion": nextDefaults.distortion,
				"panorama.pan": nextDefaults.pan,
				"panorama.tilt": nextDefaults.tilt,
				"panorama.roll": nextDefaults.roll,
			},
			"Panorama projection update",
		);
	};
	const stitchMode = resolveSelectableStitchMode(
		element.params["panorama.stitchMode"],
	);
	const stitchModes = getAvailableStitchModes();
	// Settings belong to the provider that serves the SELECTED mode: a build may
	// expose modes from more than one provider.
	const activeProvider = getStitchProviderForMode(stitchMode);
	const activeProviderSettings = activeProvider?.settings ?? [];
	const onStitchModeChange = (next: string) => {
		if (!canSelectStitchMode(next)) return;
		applyStaticParams({ "panorama.stitchMode": next });
	};

	const spatialAudioEnabled =
		element.params["panorama.spatialAudio.enabled"] === true;
	const spatialAudioOutput =
		(element.params["panorama.spatialAudio.output"] as string | undefined) ??
		"stereo";
	// Ambisonic support is decided by two facts on the asset:
	//   1) Public format defaults (insta360, dji) or explicit generic ambisonic metadata.
	//   2) audio.channels === 4 — probed at media import / project load by
	//      the host MediaManager, so the gate resolves without playback.
	//
	// The section is entirely hidden for non-AmbiX-capable panoramas: no
	// reason to show a switch the user can never flip. For AmbiX-capable
	// formats we surface three sub-states:
	//   - channels === 4                → switch enabled
	//   - channels present but ≠ 4      → switch locked w/ mismatch hint
	//   - channels not probed yet       → switch locked w/ pending hint
	// The property panel re-renders through the host's media subscription
	// when the probe writes back, so the "pending" state resolves on its
	// own without the user reopening the tab.
	const panoramic = mediaAsset?.panoramic as
		| { sourceDevice?: string; ambisonic?: boolean }
		| undefined;
	const sourceDevice = panoramic?.sourceDevice;
	const audioChannels = (mediaAsset?.audio as { channels?: number } | undefined)
		?.channels;
	const showSpatialAudioSection =
		panoramic?.ambisonic === true ||
		sourceDevice === "insta360" ||
		sourceDevice === "dji";
	const ambisonicStatus: "ambisonic" | "non-ambisonic" | "unknown" =
		typeof audioChannels !== "number"
			? "unknown"
			: audioChannels === 4
				? "ambisonic"
				: "non-ambisonic";
	const canEnableSpatialAudio = ambisonicStatus === "ambisonic";
	const onSpatialAudioToggle = (next: boolean) => {
		applyStaticParams({ "panorama.spatialAudio.enabled": next });
	};
	const onSpatialAudioOutputChange = (next: string) => {
		applyStaticParams({ "panorama.spatialAudio.output": next });
	};

	return (
		<div className="flex flex-col">
			{isLocked && (
				<div
					role="status"
					aria-live="polite"
					className="mx-3 mt-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
				>
					{t("plugin.panorama.playback_locked_notice")}
				</div>
			)}
			<Section collapsible sectionKey={`${element.id}:panorama-stitch`}>
				<SectionHeader>
					<SectionTitle>{t("plugin.panorama.section.stitch")}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<Select
						value={stitchMode}
						onValueChange={onStitchModeChange}
						disabled={isLocked}
					>
						<SelectTrigger className="w-full" data-stitch-mode={stitchMode}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{stitchModes.map((mode) => (
								<SelectItem key={mode} value={mode}>
									{t(getStitchModeLabel(mode))}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					{activeProviderSettings.map((setting) => {
						if (
							setting.hideOutsideStitchModes &&
							setting.stitchModes &&
							!setting.stitchModes.includes(stitchMode)
						) {
							return null;
						}
						if (
							setting.requiresEnabled &&
							element.params[setting.requiresEnabled] !== true
						) {
							return null;
						}
						const value = element.params[setting.key];
						const isDisabled =
							isLocked ||
							(setting.stitchModes &&
								!setting.stitchModes.includes(stitchMode));
						const label = t(setting.label);
						if (setting.type === "select") {
							return (
								<SectionField key={setting.key} label={label}>
									<Select
										value={
											setting.options.find((option) => option.value === value)
												?.value ?? setting.default
										}
										disabled={isDisabled}
										onValueChange={(next) =>
											applyStaticParams({ [setting.key]: next })
										}
									>
										<SelectTrigger
											className="w-full"
											aria-label={label}
											data-testid={`panorama-setting-${setting.key}`}
											data-param-key={setting.key}
										>
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											{setting.options.map((option) => (
												<SelectItem key={option.value} value={option.value}>
													{t(option.label)}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</SectionField>
							);
						}
						return (
							<SectionField key={setting.key} label={label}>
								<Switch
									checked={typeof value === "boolean" ? value : setting.default}
									disabled={isDisabled}
									aria-label={label}
									data-testid={`panorama-setting-${setting.key}`}
									data-param-key={setting.key}
									onCheckedChange={(next) => {
										applyStaticParams({ [setting.key]: next });
									}}
								/>
							</SectionField>
						);
					})}
				</SectionContent>
			</Section>

			<Section collapsible sectionKey={`${element.id}:panorama-mode`}>
				<SectionHeader>
					<SectionTitle>{t("plugin.panorama.section.projection")}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<Select
						value={String(
							element.params["panorama.preset"] ??
								(mode === "little-planet" ? "wide" : mode),
						)}
						onValueChange={onModeChange}
						disabled={isLocked}
					>
						<SelectTrigger className="w-full">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{PANORAMA_MODE_OPTIONS.map((option) => (
								<SelectItem key={option.value} value={option.value}>
									{t(option.label)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					{mode === "erp" && (
						<p className="text-muted-foreground pt-1 text-xs">
							{t("plugin.panorama.field.erp_hint")}
						</p>
					)}
					{mode === "avm" && (
						<p className="text-muted-foreground pt-1 text-xs">
							{t("plugin.panorama.field.avm_hint")}
						</p>
					)}
				</SectionContent>
			</Section>

			<Section collapsible sectionKey={`${element.id}:panorama-params`}>
				<SectionHeader>
					<SectionTitle>{t("plugin.panorama.section.parameters")}</SectionTitle>
				</SectionHeader>
				<SectionContent>
					<SectionFields>
						{mode !== "erp" && (
							<>
								<PanoramaSliderField
									element={element}
									trackId={trackId}
									paramKey="panorama.fov"
									label={t("plugin.panorama.params.fov")}
									min={metrics?.[1] ?? 1}
									max={metrics?.[2] ?? 180}
									scaleMin={metrics?.[6] ?? 1}
									scaleMax={metrics?.[7] ?? 180}
									step={0.1}
									suffix="°"
									onZoom={
										mode === "little-planet" && !zoomOwnedByMovement
											? zoomCamera
											: undefined
									}
								/>
								{mode !== "avm" && (
									<PanoramaSliderField
										element={element}
										trackId={trackId}
										paramKey="panorama.distortion"
										label={t("plugin.panorama.params.distortion")}
										min={metrics?.[3] ?? 0}
										max={metrics?.[4] ?? 1}
										scaleMin={0}
										scaleMax={1}
										step={0.01}
									/>
								)}
							</>
						)}
						{mode === "avm" && (
							<PanoramaSliderField
								element={element}
								trackId={trackId}
								paramKey="panorama.avmDistance"
								label={t("plugin.panorama.params.avm_distance")}
								min={1}
								max={8}
								step={0.1}
								suffix="m"
							/>
						)}
						<PanoramaAngleField
							element={element}
							trackId={trackId}
							paramKey="panorama.pan"
							label={t("plugin.panorama.params.pan")}
							turnDegrees={360}
							step={1}
							suffix="°"
						/>
						<PanoramaAngleField
							element={element}
							trackId={trackId}
							paramKey="panorama.tilt"
							label={t("plugin.panorama.params.tilt")}
							turnDegrees={360}
							step={1}
							suffix="°"
						/>
						<PanoramaAngleField
							element={element}
							trackId={trackId}
							paramKey="panorama.roll"
							label={t("plugin.panorama.params.roll")}
							turnDegrees={360}
							step={1}
							suffix="°"
						/>
					</SectionFields>
				</SectionContent>
			</Section>

			<PanoramaOnlineCalibrationSection
				elementId={element.id}
				mediaId={mediaId}
				hasOnlineCalibration={hasOnlineCalibration}
			/>

			{showSpatialAudioSection && (
				<Section
					collapsible
					sectionKey={`${element.id}:panorama-spatial-audio`}
				>
					<SectionHeader>
						<SectionTitle>
							{t("plugin.panorama.section.spatial_audio")}
						</SectionTitle>
					</SectionHeader>
					<SectionContent>
						<SectionFields>
							<SectionField label={t("plugin.panorama.field.enable")}>
								<Switch
									checked={spatialAudioEnabled}
									disabled={isLocked || !canEnableSpatialAudio}
									onCheckedChange={onSpatialAudioToggle}
								/>
							</SectionField>
							{spatialAudioEnabled && (
								<SectionField label={t("plugin.panorama.field.output")}>
									<Select
										value={spatialAudioOutput}
										disabled={isLocked || !canEnableSpatialAudio}
										onValueChange={onSpatialAudioOutputChange}
									>
										<SelectTrigger className="w-full">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											<SelectItem value="stereo">
												{t("plugin.panorama.output.stereo")}
											</SelectItem>
											<SelectItem value="binaural">
												{t("plugin.panorama.output.binaural")}
											</SelectItem>
										</SelectContent>
									</Select>
								</SectionField>
							)}
						</SectionFields>
						{ambisonicStatus === "non-ambisonic" && (
							<p className="text-muted-foreground pt-1 text-xs">
								{t("plugin.panorama.field.spatial_audio_channels_mismatch")}
							</p>
						)}
						{ambisonicStatus === "unknown" && (
							<p className="text-muted-foreground pt-1 text-xs">
								{t("plugin.panorama.field.spatial_audio_pending")}
							</p>
						)}
					</SectionContent>
				</Section>
			)}
		</div>
	);
}

export function buildPanoramaTab({
	element,
	mediaAsset,
}: {
	element: PanoramaElement;
	mediaAsset: Record<string, unknown> | undefined;
}): PluginPropertyTab {
	return {
		id: "panorama",
		label: "plugin.panorama.tab.label",
		icon: (
			<svg
				width={16}
				height={16}
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth={2}
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden="true"
			>
				<path d="M2 6c2 0 4.5 1.5 10 1.5S20 6 22 6v12c-2 0-4.5-1.5-10-1.5S4 18 2 18V6Z" />
				<path d="M12 7.5v9" />
				<path d="M7 7.2v9.6" />
				<path d="M17 7.2v9.6" />
			</svg>
		),
		content: ({ trackId }) => (
			<PanoramaTabContent
				element={element}
				trackId={trackId}
				mediaAsset={mediaAsset}
			/>
		),
	};
}
