import {
	MIN_RETIME_RATE,
	MAX_RETIME_RATE,
	clampRetimeRate,
} from "@/lib/retime/rate";

/** UI position of 1x: reserve most of the rail for precise slow motion. */
export const NORMAL_SPEED_SLIDER_POSITION = 70;

export function speedRateToSliderPosition(rate: number): number {
	const bounded = clampRetimeRate({ rate });
	return bounded <= 1
		? ((bounded - MIN_RETIME_RATE) / (1 - MIN_RETIME_RATE)) *
				NORMAL_SPEED_SLIDER_POSITION
		: NORMAL_SPEED_SLIDER_POSITION +
				((bounded - 1) / (MAX_RETIME_RATE - 1)) *
					(100 - NORMAL_SPEED_SLIDER_POSITION);
}

export function sliderPositionToSpeedRate(position: number): number {
	const bounded = Math.max(0, Math.min(100, position));
	const rate =
		bounded <= NORMAL_SPEED_SLIDER_POSITION
			? MIN_RETIME_RATE +
				(bounded / NORMAL_SPEED_SLIDER_POSITION) * (1 - MIN_RETIME_RATE)
			: 1 +
				((bounded - NORMAL_SPEED_SLIDER_POSITION) /
					(100 - NORMAL_SPEED_SLIDER_POSITION)) *
					(MAX_RETIME_RATE - 1);
	return Math.round(rate * 100) / 100;
}
