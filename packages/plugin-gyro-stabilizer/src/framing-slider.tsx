"use client";

import { useEffect, useRef } from "react";
import { usePluginHost } from "@rimecut/api/react";
import type { ComponentProps } from "react";

type SliderProps = ComponentProps<
	ReturnType<typeof usePluginHost>["ui"]["Slider"]
>;

/** Wheel input shares the drag preview and commits once the wheel comes to rest. */
export function FramingSlider(props: SliderProps & { "aria-label"?: string }) {
	const {
		ui: { Slider },
	} = usePluginHost();
	const wrapper = useRef<HTMLDivElement>(null);
	const latest = useRef(props);
	latest.current = props;
	const stopWheel = useRef<() => void>(() => {});
	useEffect(() => {
		const node = wrapper.current;
		if (!node) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let pending: number | undefined;
		const stop = () => {
			clearTimeout(timer);
			pending = undefined;
		};
		stopWheel.current = stop;
		const wheel = (event: WheelEvent) => {
			const {
				disabled,
				min,
				max,
				step = 1,
				value,
				onValueChange,
			} = latest.current;
			if (disabled || !event.deltaY || event.ctrlKey || event.metaKey) return;
			event.preventDefault();
			event.stopPropagation();
			const current = pending ?? value[0];
			const next = Math.max(
				min,
				Math.min(
					max,
					Number((current - Math.sign(event.deltaY) * step).toFixed(6)),
				),
			);
			if (next === current) return;
			pending = next;
			onValueChange?.([next]);
			clearTimeout(timer);
			timer = setTimeout(() => {
				pending = undefined;
				latest.current.onValueCommit?.([next]);
			}, 180);
		};
		node.addEventListener("wheel", wheel, { passive: false });
		return () => {
			stop();
			node.removeEventListener("wheel", wheel);
		};
	}, []);
	return (
		<div
			ref={wrapper}
			onPointerDownCapture={() => stopWheel.current()}
			onKeyDownCapture={() => stopWheel.current()}
		>
			<Slider {...props} />
		</div>
	);
}
