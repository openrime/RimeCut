const DEFAULT_E2E_TIMEOUT_MS = 120_000;
const ANDROID_E2E_TIMEOUT_MS = 300_000;

const DEFAULT_E2E_EXCLUDES = [
	"./specs/adaptive-*.test.ts",
	"./specs/descriptor-*.test.ts",
	"./specs/tmp-*.test.ts",
] as const;

export interface E2eSpecEnvironment {
	RIMECUT_E2E_SPECS?: string;
}
export function resolveE2eExcludes(env: E2eSpecEnvironment): string[] {
	return env.RIMECUT_E2E_SPECS ? [] : [...DEFAULT_E2E_EXCLUDES];
}

export interface E2eTimeoutEnvironment {
	RIMECUT_E2E_PLATFORM?: string;
	RIMECUT_E2E_TIMEOUT_MS?: string;
}

export function resolveE2eTimeout(env: E2eTimeoutEnvironment): number {
	const fallback =
		env.RIMECUT_E2E_PLATFORM === "android"
			? ANDROID_E2E_TIMEOUT_MS
			: DEFAULT_E2E_TIMEOUT_MS;
	const override = Number(env.RIMECUT_E2E_TIMEOUT_MS);
	return Number.isFinite(override) && override > 0 ? override : fallback;
}
