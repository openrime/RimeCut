import assert from "node:assert/strict";
import test from "node:test";
import {
	buildMachineFingerprint,
	collectRunnerIdentity,
} from "../../scripts/performance/runner-identity.mjs";

const guidA = "12345678-1234-1234-1234-123456789abc";
const guidB = "abcdef12-1234-1234-1234-123456789abc";

test("hashes the Windows MachineGuid without exposing its raw value", () => {
	const first = buildMachineFingerprint({
		platform: "win32",
		machineGuid: guidA,
	});
	assert.equal(
		first,
		buildMachineFingerprint({
			platform: "win32",
			machineGuid: guidA.toUpperCase(),
		}),
	);
	assert.match(first, /^sha256:[a-f0-9]{64}$/);
	assert.equal(first.includes(guidA), false);
	assert.notEqual(
		first,
		buildMachineFingerprint({ platform: "win32", machineGuid: guidB }),
	);
});

test("rejects missing or placeholder OS machine identity", () => {
	for (const machineGuid of [
		undefined,
		"",
		"None",
		"00000000-0000-0000-0000-000000000000",
		"not-a-guid",
	]) {
		assert.throws(
			() => buildMachineFingerprint({ platform: "win32", machineGuid }),
			/MachineGuid/,
		);
	}
});

test("records compatible Runners separately without pinning one Runner ID", () => {
	const environment = {
		CI_RUNNER_ID: "runner-1",
		CI_RUNNER_SYSTEM_ID: "s_one",
		CI_RUNNER_EXECUTABLE_ARCH: "windows/amd64",
	};
	const designatedRunner = {
		platform: process.platform,
		architecture: "windows/amd64",
	};
	const first = collectRunnerIdentity({
		environment,
		designatedRunner,
		machine: { machineGuid: guidA },
	});
	const second = collectRunnerIdentity({
		environment: {
			...environment,
			CI_RUNNER_ID: "runner-2",
			CI_RUNNER_SYSTEM_ID: "s_two",
		},
		designatedRunner,
		machine: { machineGuid: guidB },
	});
	assert.equal(first.runner, "runner-1");
	assert.equal(second.runner, "runner-2");
	assert.notEqual(first.machineFingerprint, second.machineFingerprint);
	assert.throws(
		() =>
			collectRunnerIdentity({
				environment: {},
				machine: { machineGuid: guidA },
			}),
		/CI_RUNNER_ID/,
	);
	assert.throws(
		() =>
			collectRunnerIdentity({
				environment: {
					...environment,
					CI_RUNNER_EXECUTABLE_ARCH: "linux/amd64",
				},
				designatedRunner,
				machine: { machineGuid: guidA },
			}),
		/architecture mismatch/,
	);
});
