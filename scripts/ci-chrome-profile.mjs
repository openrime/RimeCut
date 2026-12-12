import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function jobProfileRoot({ CI_PROJECT_DIR, CI_JOB_ID }) {
	if (
		!CI_PROJECT_DIR ||
		!isAbsolute(CI_PROJECT_DIR) ||
		!/^\d+$/.test(CI_JOB_ID ?? "")
	) {
		throw new Error(
			"Chrome profile cleanup requires an absolute CI_PROJECT_DIR and a numeric CI_JOB_ID",
		);
	}
	return resolve(CI_PROJECT_DIR, ".ci-chrome-profiles", CI_JOB_ID);
}

export function ciChromeProfileArgs(environment = process.env) {
	if (!environment.CI_JOB_ID) return [];
	// Every WebDriver session gets a fresh profile, including benchmark samples.
	return [
		`--user-data-dir=${resolve(jobProfileRoot(environment), randomUUID())}`,
	];
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const directory = jobProfileRoot(process.env);
	await rm(directory, {
		recursive: true,
		force: true,
		maxRetries: 8,
		retryDelay: 500,
	});
	console.log(`Cleaned CI Chrome profiles: ${directory}`);
}
