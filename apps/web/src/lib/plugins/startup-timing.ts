export interface StartupTimingRecord {
	readonly phase: string;
	readonly startedAtMs: number;
	readonly pluginId?: string;
	readonly durationMs: number;
	readonly outcome: "ok" | "error";
}

/** Realm-local diagnostics: never include project IDs, paths, values or errors. */
export function createStartupTimer(
	emit: (record: StartupTimingRecord) => void = (record) =>
		console.debug("[startup-timing]", JSON.stringify(record)),
	now: () => number = () => performance.now(),
	timeOrigin = performance.timeOrigin,
) {
	return {
		async measure<T>(
			phase: string,
			operation: () => T | Promise<T>,
			pluginId?: string,
		): Promise<T> {
			const started = now();
			let outcome: StartupTimingRecord["outcome"] = "error";
			try {
				const result = await operation();
				outcome = "ok";
				return result;
			} finally {
				try {
					emit({
						phase,
						startedAtMs: timeOrigin + started,
						...(pluginId === undefined ? {} : { pluginId }),
						durationMs: Math.max(0, now() - started),
						outcome,
					});
				} catch {
					// Diagnostics must not fail or mask a startup operation.
				}
			}
		},
	};
}

export const startupTimer = createStartupTimer();
