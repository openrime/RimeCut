"use client";

import { useEffect, useRef } from "react";
import { useEditor } from "@/hooks/use-editor";
import { useT } from "@/lib/i18n";
import { MeterChannel, MeterReadings } from "./audio-meter-display";

export function AudioMeterPanel() {
	const editor = useEditor();
	const t = useT("editor.panels");
	const canvasRef = useRef<HTMLCanvasElement>(null);

	useEffect(() => {
		const canvas = canvasRef.current;
		const ctx = canvas?.getContext("2d");
		if (!canvas || !ctx) return;
		const meter = editor.audio.outputMeter;
		const channels = [new MeterChannel(), new MeterChannel()];
		let generation = meter.generation;
		const readings = new MeterReadings();
		let release: (() => void) | null = null;
		let frame = 0;
		let width = 0;
		let height = 0;
		let dpr = 0;

		const clear = () => {
			meter.reset();
			for (const channel of channels) channel.reset();
		};
		const unsubscribeSeek = editor.playback.onSeek(clear);
		const unsubscribePlayback = editor.playback.subscribe(() => {
			if (!editor.playback.getIsPlaying()) clear();
		});
		let projectId = editor.project.getActiveOrNull()?.metadata.id;
		const unsubscribeProject = editor.project.subscribe(() => {
			const nextId = editor.project.getActiveOrNull()?.metadata.id;
			if (nextId !== projectId) {
				projectId = nextId;
				clear();
			}
		});

		const draw = (now: number) => {
			const rect = canvas.getBoundingClientRect();
			const ratio = window.devicePixelRatio || 1;
			if (width !== rect.width || height !== rect.height || dpr !== ratio) {
				width = rect.width;
				height = rect.height;
				dpr = ratio;
				canvas.width = Math.round(width * dpr);
				canvas.height = Math.round(height * dpr);
				ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			}
			if (generation !== meter.generation) {
				generation = meter.generation;
				for (const channel of channels) channel.reset();
			}
			ctx.clearRect(0, 0, width, height);
			const top = 8;
			const bottom = Math.max(top, height - 22);
			const range = bottom - top;
			const y = (db: number) => bottom - ((db + 60) / 60) * range;
			const playing =
				editor.playback.getIsPlaying() && meter.status === "ready";
			readings.update(meter.peaks, meter.reportSequence, now, playing);
			ctx.font = "10px monospace";
			ctx.textBaseline = "middle";
			for (let c = 0; c < 2; c++) {
				const channel = channels[c];
				channel.update(readings.levels[c], now);
				const x = 10 + c * 19;
				ctx.fillStyle = "#282b30";
				ctx.fillRect(x, top, 13, range);
				for (const [low, high, color] of ZONES) {
					const upper = Math.min(high, channel.db);
					if (upper <= low) continue;
					ctx.fillStyle = color;
					ctx.fillRect(x, y(upper), 13, y(low) - y(upper));
				}
				if (channel.peakDb > -60) {
					ctx.fillStyle = channel.peakDb >= -3 ? "#df6264" : "#e9d16b";
					ctx.fillRect(x, Math.max(top, y(channel.peakDb)), 13, 2);
				}
				ctx.fillStyle = "#b5b7be";
				ctx.fillText(c === 0 ? "L" : "R", x + 3, height - 9);
			}
			ctx.fillStyle = "#999ca6";
			const ticks = range < 120 ? COMPACT_TICKS : TICKS;
			for (const db of ticks) ctx.fillText(String(db), 50, y(db));
			if (meter.status === "unavailable") {
				ctx.fillStyle = "#b5b7be";
				ctx.fillText("—", 11, top + range / 2);
				ctx.fillText("—", 30, top + range / 2);
			}
			frame = requestAnimationFrame(draw);
		};
		const visibility = () => {
			cancelAnimationFrame(frame);
			release?.();
			release = null;
			clear();
			if (!document.hidden) {
				release = meter.acquire();
				frame = requestAnimationFrame(draw);
			}
		};
		document.addEventListener("visibilitychange", visibility);
		visibility();
		return () => {
			cancelAnimationFrame(frame);
			document.removeEventListener("visibilitychange", visibility);
			unsubscribeSeek();
			unsubscribePlayback();
			unsubscribeProject();
			release?.();
		};
	}, [editor]);

	return (
		<aside
			className="flex w-[88px] shrink-0 flex-col overflow-hidden border-l"
			aria-label={t("audioMeter.label")}
		>
			<div className="text-muted-foreground shrink-0 py-1 text-center text-[10px]">
				{t("audioMeter.title")}
			</div>
			<canvas
				ref={canvasRef}
				className="min-h-0 w-full flex-1"
				role="img"
				aria-label={t("audioMeter.description")}
			/>
		</aside>
	);
}

const ZONES: ReadonlyArray<readonly [number, number, string]> = [
	[-60, -12, "#45bb78"],
	[-12, -3, "#d8ba4a"],
	[-3, 0, "#df6264"],
];
const TICKS = [0, -6, -12, -24, -36, -60];
const COMPACT_TICKS = [0, -12, -60];
