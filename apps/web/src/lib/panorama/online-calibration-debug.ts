/** Detailed calibration traces are opt-in for a diagnostic host build. */
export function isOnlineCalibrationDebugEnabled(): boolean {
	return process.env.NEXT_PUBLIC_ONLINE_CALIBRATION_DEBUG === "1";
}
