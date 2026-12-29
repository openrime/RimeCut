/** Shared by the panel and agent: causal modes have independent tuning. */
export function gyroModeParamKeys(mode: unknown) {
	const causal = mode === "online" || mode === "semi-online";
	return {
		fusion: causal ? "gyro.onlineFusionMethod" : "gyro.fusionMethod",
		smoothing: causal ? "gyro.onlineSmoothingMethod" : "gyro.smoothingMethod",
		gravity: causal ? "gyro.onlineGravityAssist" : "gyro.gravityAssist",
		smoothness: causal ? "gyro.onlineSmoothness" : "gyro.smoothness",
		horizonLock: causal ? "gyro.onlineHorizonLock" : "gyro.horizonLock",
		horizonRoll: causal ? "gyro.onlineHorizonRoll" : "gyro.horizonRoll",
		syncOffset: causal ? "gyro.onlineSyncOffset" : "gyro.syncOffset",
	};
}
