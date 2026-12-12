const driverEnvironmentKeys = new Set(
	[
		"PATH",
		"PATHEXT",
		"TEMP",
		"TMP",
		"SystemRoot",
		"WINDIR",
		"COMSPEC",
		"LOCALAPPDATA",
		"APPDATA",
		"USERPROFILE",
		"PROGRAMFILES",
		"PROGRAMFILES(X86)",
		"CI_PROJECT_DIR",
		"CI_COMMIT_SHA",
		"CI_RUNNER_ID",
		"CI_JOB_ID",
		"CI_PIPELINE_ID",
		"RIMECUT_PERFORMANCE_BASE_URL",
		"RIMECUT_PERFORMANCE_DRIVER",
		"RIMECUT_PERFORMANCE_HEADLESS",
		"RIMECUT_PERFORMANCE_BROWSER_VERSION",
		"RIMECUT_CHROME_BINARY",
		"RIMECUT_CHROMEDRIVER",
		"RIMECUT_CHROMEDRIVER_PORT",
		"RIMECUT_WEBDRIVER_URL",
		"RIMECUT_FFPROBE",
	].map((key) => key.toUpperCase()),
);

export function sanitizeDriverEnvironment(environment) {
	return Object.fromEntries(
		Object.entries(environment).filter(
			([key, value]) =>
				driverEnvironmentKeys.has(key.toUpperCase()) &&
				typeof value === "string",
		),
	);
}

export async function resolveSystemIdFromJob({
	environment = process.env,
	request = fetch,
} = {}) {
	if (
		!environment.CI_API_V4_URL ||
		!environment.CI_JOB_TOKEN ||
		!environment.CI_JOB_ID ||
		!environment.CI_RUNNER_ID
	) {
		throw new Error(
			"CI job and runner identity are required to resolve the manager system ID",
		);
	}
	const response = await request(`${environment.CI_API_V4_URL}/job`, {
		headers: { "JOB-TOKEN": environment.CI_JOB_TOKEN },
		redirect: "error",
		signal: AbortSignal.timeout(20_000),
	});
	if (!response.ok)
		throw new Error(
			`cannot resolve Runner system ID: job API HTTP ${response.status}`,
		);
	const job = await response.json();
	if (
		String(job.id) !== environment.CI_JOB_ID ||
		String(job.runner?.id) !== environment.CI_RUNNER_ID
	) {
		throw new Error(
			"CI job/runner identity mismatch while resolving the system ID",
		);
	}
	const systemId = job.runner_manager?.system_id;
	if (typeof systemId !== "string" || !systemId.trim()) {
		throw new Error("CI job identity API did not supply runner_manager.system_id");
	}
	if (
		environment.CI_RUNNER_SYSTEM_ID &&
		environment.CI_RUNNER_SYSTEM_ID !== systemId
	) {
		throw new Error(
			"CI_RUNNER_SYSTEM_ID does not match the authoritative GitLab runner manager",
		);
	}
	return systemId;
}
