import type { GaugeElement } from "@/lib/timeline";

import type { SourceOrientationFrame } from "@rimecut/api";

/** Saved observer orbit: yaw about NED down, pitch about FRD right. */
export function bodyFrdObserverQuaternion(
	yaw: number,
	pitch: number,
): [number, number, number, number] {
	const cy = Math.cos(yaw);
	const sy = Math.sin(yaw);
	const cp = Math.cos(pitch);
	const sp = Math.sin(pitch);
	return [cy * cp, -sy * sp, cy * sp, sy * cp];
}

type Quaternion = readonly [number, number, number, number];

function normalizeQuaternion(
	value: Quaternion,
): [number, number, number, number] | null {
	if (!value.every(Number.isFinite)) return null;
	const scale = Math.max(...value.map(Math.abs));
	if (scale === 0) return null;
	const scaled = value.map((component) => component / scale);
	const length = Math.hypot(...scaled);
	return scaled.map((component) => component / length) as [
		number,
		number,
		number,
		number,
	];
}

function multiplyQuaternion(
	[a, b, c, d]: Quaternion,
	[e, f, g, h]: Quaternion,
): [number, number, number, number] {
	return [
		a * e - b * f - c * g - d * h,
		a * f + b * e + c * h - d * g,
		a * g - b * h + c * e + d * f,
		a * h + b * g - c * f + d * e,
	];
}

/** Convert target⁻¹ × current from the producer body basis into FRD. */
export function stabilizationDeltaInFrd(
	correction: Quaternion,
	sourceFrame: SourceOrientationFrame,
): [number, number, number, number] | null {
	const delta = normalizeQuaternion(correction);
	const bodyFromFrd = normalizeQuaternion(sourceFrame.bodyFromFrd);
	if (!delta || !bodyFromFrd) return null;
	const [w, x, y, z] = bodyFromFrd;
	return normalizeQuaternion(
		multiplyQuaternion(multiplyQuaternion([w, -x, -y, -z], delta), bodyFromFrd),
	);
}

export const DEFAULT_MOTION_ATTITUDE_PROPS = {
	observerYaw: 0,
	observerPitch: -25,
	observerZoom: 1,
	showX: true,
	showY: true,
	showZ: true,
	showLabels: true,
	centerShape: "sphere",
	axisXColor: "#ef4444",
	axisYColor: "#22c55e",
	axisZColor: "#3b82f6",
	showOutputDirection: false,
} as const;

export const MOTION_OBSERVER_ZOOM_MIN = 0.5;
export const MOTION_OBSERVER_ZOOM_MAX = 2.5;

export interface MotionAttitudeProps {
	observerYaw: number;
	observerPitch: number;
	observerZoom: number;
	showX: boolean;
	showY: boolean;
	showZ: boolean;
	showLabels: boolean;
	centerShape: "sphere" | "cube" | "helmet";
	axisXColor: string;
	axisYColor: string;
	axisZColor: string;
	showOutputDirection: boolean;
}

export function resolveMotionAttitudeProps(
	props: GaugeElement["props"] = {},
): MotionAttitudeProps {
	const finite = (key: "observerYaw" | "observerPitch" | "observerZoom") => {
		const value = props[key];
		return typeof value === "number" && Number.isFinite(value)
			? value
			: DEFAULT_MOTION_ATTITUDE_PROPS[key];
	};
	const boolean = (
		key: "showX" | "showY" | "showZ" | "showLabels" | "showOutputDirection",
	) => {
		const value = props[key];
		return typeof value === "boolean"
			? value
			: DEFAULT_MOTION_ATTITUDE_PROPS[key];
	};
	const color = (key: "axisXColor" | "axisYColor" | "axisZColor") => {
		const value = props[key];
		return typeof value === "string" &&
			/^#[\da-f]{6}([\da-f]{2})?$/i.test(value)
			? value
			: DEFAULT_MOTION_ATTITUDE_PROPS[key];
	};
	return {
		observerYaw: ((((finite("observerYaw") + 180) % 360) + 360) % 360) - 180,
		observerPitch: Math.max(-89, Math.min(89, finite("observerPitch"))),
		observerZoom: Math.max(
			MOTION_OBSERVER_ZOOM_MIN,
			Math.min(MOTION_OBSERVER_ZOOM_MAX, finite("observerZoom")),
		),
		showX: boolean("showX"),
		showY: boolean("showY"),
		showZ: boolean("showZ"),
		showLabels: boolean("showLabels"),
		centerShape:
			props.centerShape === "helmet"
				? "helmet"
				: props.centerShape === "cube"
					? "cube"
					: "sphere",
		axisXColor: color("axisXColor"),
		axisYColor: color("axisYColor"),
		axisZColor: color("axisZColor"),
		showOutputDirection: boolean("showOutputDirection"),
	};
}

/** Explicit replacement only: the saved source, timing and 2D composition stay intact. */
export function replaceLegacyGlobe(element: GaugeElement): GaugeElement {
	return {
		...element,
		gaugeId: "motion-attitude",
		name: "gauge.widget.motion-attitude",
		bindings: {},
		props: { ...DEFAULT_MOTION_ATTITUDE_PROPS },
	};
}

export function hasMotionAttitudeData(asset: unknown): boolean {
	if (!asset || typeof asset !== "object" || !("gyro" in asset)) return false;
	const gyro = asset.gyro;
	return Boolean(
		gyro &&
			typeof gyro === "object" &&
			(("hasImu" in gyro && gyro.hasImu === true) ||
				("hasQuaternions" in gyro && gyro.hasQuaternions === true) ||
				("hasCurrentOrientations" in gyro &&
					gyro.hasCurrentOrientations === true)),
	);
}
