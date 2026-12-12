import assert from "node:assert/strict";
import test from "node:test";

import {
	resolveSystemIdFromJob,
	sanitizeDriverEnvironment,
} from "../../scripts/performance/ci-identity.mjs";

test("resolves actual manager system identity from the current authenticated GitLab job", async () => {
	const environment = {
		CI_API_V4_URL: "http://gitlab.invalid/api/v4",
		CI_JOB_ID: "123",
		CI_RUNNER_ID: "21",
		CI_JOB_TOKEN: "job-token",
	};
	const result = await resolveSystemIdFromJob({
		environment,
		request: async (url, options) => {
			assert.equal(url, "http://gitlab.invalid/api/v4/job");
			assert.equal(options.headers["JOB-TOKEN"], "job-token");
			return {
				ok: true,
				json: async () => ({
					id: 123,
					runner: { id: 21 },
					runner_manager: { system_id: "s_first" },
				}),
			};
		},
	});
	assert.equal(result, "s_first");
});

test("rejects a preset system ID that differs from the current job manager", async () => {
	await assert.rejects(
		resolveSystemIdFromJob({
			environment: {
				CI_API_V4_URL: "http://gitlab.invalid/api/v4",
				CI_JOB_ID: "123",
				CI_RUNNER_ID: "21",
				CI_JOB_TOKEN: "job-token",
				CI_RUNNER_SYSTEM_ID: "s_stale",
			},
			request: async () => ({
				ok: true,
				json: async () => ({
					id: 123,
					runner: { id: 21 },
					runner_manager: { system_id: "s_current" },
				}),
			}),
		}),
		/does not match/,
	);
});

test("rejects a job response without an authoritative runner manager", async () => {
	await assert.rejects(
		resolveSystemIdFromJob({
			environment: {
				CI_API_V4_URL: "http://gitlab.invalid/api/v4",
				CI_JOB_ID: "123",
				CI_RUNNER_ID: "21",
				CI_JOB_TOKEN: "job-token",
				CI_RUNNER_SYSTEM_ID: "s_preset",
			},
			request: async () => ({
				ok: true,
				json: async () => ({ id: 123, runner: { id: 21 } }),
			}),
		}),
		/did not supply runner_manager/,
	);
});

test("rejects a mismatching job/runner response rather than binding another machine", async () => {
	await assert.rejects(
		resolveSystemIdFromJob({
			environment: {
				CI_API_V4_URL: "http://gitlab.invalid/api/v4",
				CI_JOB_ID: "123",
				CI_RUNNER_ID: "21",
				CI_JOB_TOKEN: "job-token",
			},
			request: async () => ({
				ok: true,
				json: async () => ({
					id: 124,
					runner: { id: 22 },
					runner_manager: { system_id: "s_other" },
				}),
			}),
		}),
		/identity mismatch/,
	);
});

test("passes only explicit runtime and browser configuration to the measurement process", () => {
	const result = sanitizeDriverEnvironment({
		CI_JOB_TOKEN: "a",
		ACCESS_TOKEN: "b",
		MY_PASSWORD: "c",
		SSH_PRIVATE_KEY: "d",
		UNRELATED_API_KEY: "e",
		ARBITRARY_VALUE: "no",
		RIMECUT_PERFORMANCE_BASE_URL: "http://localhost:5186",
		RIMECUT_PERFORMANCE_DRIVER: '["node", "driver.mjs"]',
		RIMECUT_CHROME_BINARY: "chrome.exe",
		RIMECUT_WEBDRIVER_URL: "http://127.0.0.1:9515",
		CI_COMMIT_SHA: "abc",
		CI_RUNNER_ID: "21",
		CI_JOB_ID: "123",
		CI_PIPELINE_ID: "456",
		PATH: "tools",
		TEMP: "temp",
		SystemRoot: "C:\\Windows",
		LOCALAPPDATA: "cache",
	});
	assert.deepEqual(result, {
		RIMECUT_PERFORMANCE_BASE_URL: "http://localhost:5186",
		RIMECUT_PERFORMANCE_DRIVER: '["node", "driver.mjs"]',
		RIMECUT_CHROME_BINARY: "chrome.exe",
		RIMECUT_WEBDRIVER_URL: "http://127.0.0.1:9515",
		CI_COMMIT_SHA: "abc",
		CI_RUNNER_ID: "21",
		CI_JOB_ID: "123",
		CI_PIPELINE_ID: "456",
		PATH: "tools",
		TEMP: "temp",
		SystemRoot: "C:\\Windows",
		LOCALAPPDATA: "cache",
	});
});

test("keeps Windows Path spelling while refusing case-variant credentials", () => {
	assert.deepEqual(
		sanitizeDriverEnvironment({
			Path: "C:\\Tools",
			SystemRoot: "C:\\Windows",
			Api_Key: "secret",
			CI_JOB_TOKEN: "token",
		}),
		{ Path: "C:\\Tools", SystemRoot: "C:\\Windows" },
	);
});
