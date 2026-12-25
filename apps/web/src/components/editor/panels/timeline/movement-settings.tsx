"use client";

import { useState } from "react";
import { clampSphereCamera, sphereCameraMetrics } from "rimecut-wasm";
import type { MovementRange } from "@rimecut/api";
import type { VideoElement } from "@/lib/timeline";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { SlidersHorizontal } from "lucide-react";
import { useT } from "@/lib/i18n";
import { useEditor } from "@/hooks/use-editor";
import { TICKS_PER_SECOND } from "@/lib/wasm";
import { evaluateMovement, updateMovementRange } from "@/lib/movement";

export function MovementSettings({
	range,
	element,
	trackId,
}: {
	range: MovementRange;
	element: VideoElement;
	trackId: string;
}) {
	const [open, setOpen] = useState(false);
	const t = useT("editor.panels");
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<button
					type="button"
					data-testid="movement-settings-button"
					aria-label={t("assets.movement.settings")}
					title={t("assets.movement.settings")}
					className="flex size-3.5 shrink-0 items-center justify-center rounded text-cyan-300 hover:text-white focus-visible:ring-1 focus-visible:ring-cyan-300"
					onKeyDown={(event) => event.stopPropagation()}
				>
					<SlidersHorizontal className="size-3" />
				</button>
			</PopoverTrigger>
			<PopoverContent
				className="w-72"
				onKeyDown={(event) => event.stopPropagation()}
			>
				{open && (
					<MovementSettingsForm
						range={range}
						element={element}
						trackId={trackId}
						onDone={() => setOpen(false)}
					/>
				)}
			</PopoverContent>
		</Popover>
	);
}

function MovementSettingsForm({
	range,
	element,
	trackId,
	onDone,
}: {
	range: MovementRange;
	element: VideoElement;
	trackId: string;
	onDone: () => void;
}) {
	const t = useT("editor.panels");
	const isAvm =
		(range.params?.["panorama.mode"] ?? element.params?.["panorama.mode"]) ===
		"avm";
	const aspect = useEditor((editor) => {
		const { width, height } = editor.project.getActive().settings.canvasSize;
		return width / height;
	});
	const initialFov = evaluateMovement({
		movements: [range],
		propertyPath: "panorama.fov",
		localTime: range.startTime,
	});
	const finalFov = evaluateMovement({
		movements: [range],
		propertyPath: "panorama.fov",
		localTime: range.startTime + range.duration,
	});
	const [duration, setDuration] = useState(
		String(range.duration / TICKS_PER_SECOND),
	);
	const [fov, setFov] = useState(
		initialFov === undefined ? "" : String(initialFov),
	);
	const [endFov, setEndFov] = useState(
		finalFov === undefined ? "" : String(finalFov),
	);
	const [error, setError] = useState("");
	const [saving, setSaving] = useState(false);
	const endpointLimits = (
		at: number,
		current: number | undefined,
	): [number, number] => {
		if (isAvm) return [1, 180];
		const e =
			evaluateMovement({
				movements: [range],
				propertyPath: "panorama.distortion",
				localTime: at,
			}) ?? Number(element.params?.["panorama.distortion"] ?? 0.6);
		const rawFov =
			current ?? Number(element.params?.["panorama.fov"] ?? 142.39687295379153);
		const [clampedFov, clampedE] = clampSphereCamera(rawFov, e);
		const metrics = sphereCameraMetrics(clampedFov, clampedE, aspect);
		return [metrics[1], metrics[2]];
	};
	const startLimits = endpointLimits(range.startTime, initialFov);
	const endLimits = endpointLimits(range.startTime + range.duration, finalFov);
	return (
		<form
			className="space-y-3"
			onSubmit={async (event) => {
				event.preventDefault();
				if (saving) return;
				setError("");
				const ticks = Math.round(Number(duration) * TICKS_PER_SECOND);
				if (!duration.trim() || !Number.isSafeInteger(ticks) || ticks < 1) {
					setError(t("assets.movement.invalid_duration"));
					return;
				}
				const newFov = Number(fov);
				const newEndFov = Number(endFov);
				const changedFov =
					fov !== (initialFov === undefined ? "" : String(initialFov)) ||
					endFov !== (finalFov === undefined ? "" : String(finalFov));
				if (
					changedFov &&
					(!fov.trim() ||
						!endFov.trim() ||
						[newFov, newEndFov].some(
							(value, index) =>
								!Number.isFinite(value) ||
								value < [startLimits, endLimits][index][0] ||
								value > [startLimits, endLimits][index][1],
						))
				) {
					setError(t("assets.movement.invalid_fov"));
					return;
				}
				setSaving(true);
				try {
					await updateMovementRange({
						trackId,
						elementId: element.id,
						movementId: range.id,
						patch: { duration: ticks },
						fovEndpoints: changedFov
							? { start: newFov, end: newEndFov }
							: undefined,
					});
					onDone();
				} catch (cause) {
					setError(cause instanceof Error ? cause.message : String(cause));
				} finally {
					setSaving(false);
				}
			}}
		>
			<h3 className="text-sm font-medium">{t("assets.movement.settings")}</h3>
			<label htmlFor="movement-duration" className="block space-y-1 text-xs">
				<span>{t("assets.movement.duration_label")}</span>
				<Input
					id="movement-duration"
					data-testid="movement-duration-input"
					type="number"
					required
					step="any"
					min={1 / TICKS_PER_SECOND}
					value={duration}
					onChange={(event) => setDuration(event.target.value)}
				/>
			</label>
			<label htmlFor="movement-fov" className="block space-y-1 text-xs">
				<span>{t("assets.movement.fov_label")}</span>
				<Input
					id="movement-fov"
					data-testid="movement-fov-input"
					type="number"
					step="any"
					min={startLimits[0]}
					max={startLimits[1]}
					placeholder={t("assets.movement.fov_inherit")}
					value={fov}
					onChange={(event) => setFov(event.target.value)}
				/>
			</label>
			<label htmlFor="movement-end-fov" className="block space-y-1 text-xs">
				<span>{t("assets.movement.end_fov_label")}</span>
				<Input
					id="movement-end-fov"
					data-testid="movement-end-fov-input"
					type="number"
					step="any"
					min={endLimits[0]}
					max={endLimits[1]}
					placeholder={t("assets.movement.fov_inherit")}
					value={endFov}
					onChange={(event) => setEndFov(event.target.value)}
				/>
			</label>
			<p className="text-xs text-muted-foreground">
				{t("assets.movement.fov_hint")}
			</p>
			{error && (
				<p role="alert" className="text-xs text-destructive">
					{error}
				</p>
			)}
			<Button
				type="submit"
				size="sm"
				disabled={saving}
				data-testid="movement-settings-apply"
			>
				{t("assets.movement.apply_settings")}
			</Button>
		</form>
	);
}
