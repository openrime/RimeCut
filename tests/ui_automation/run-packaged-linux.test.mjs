import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import test from "node:test";
import {
	RunnerError,
	artifactVerifierArgs,
	createCancellationController,
	ensureFailureDiagnostics,
	inspectZipEntries,
	missingRuntimeCommands,
	parseOptions,
	probeWebdriverPortResidue,
	recordFirstFailure,
	runGuarded,
	selectPort,
	stopOwnedGroup,
	validateArchiveEntryNames,
	validateArchiveEntryTypes,
	verifyWebdriverListenerOwnership,
} from "./run-packaged-linux.mjs";

const commit = "620046f87382ac7f19abfdd06ef5a1a5a8dc447b";
const options = {
	project: "cam_algo_simu_dev/rimecut",
	commit,
	pipeline: "5545",
	producerJob: "56525",
	version: "0.1.15",
};

test("binds every producer identity when verifying and selecting the AppImage", () => {
	for (const mode of ["verify", "path"]) {
		const args = artifactVerifierArgs(mode, options, "/delivery");
		for (const [flag, value] of [
			["--project", options.project],
			["--commit", options.commit],
			["--pipeline", options.pipeline],
			["--job", options.producerJob],
			["--platform", "linux"],
			["--version", options.version],
		])
			assert.equal(args[args.indexOf(flag) + 1], value);
		if (mode === "path")
			assert.deepEqual(args.slice(-2), ["--role", "appimage"]);
	}
});

test("requires an explicit same-pipeline producer job", () => {
	assert.throws(
		() =>
			parseOptions(
				[
					"run",
					"--artifact",
					"/delivery",
					"--project",
					options.project,
					"--commit",
					commit,
					"--pipeline",
					"5545",
					"--version",
					"0.1.15",
				],
				{},
			),
		(error) =>
			error instanceof RunnerError && /producer-job/.test(error.message),
	);
});

test("accepts one exact delivery tree and rejects archive escape or extras", () => {
	assert.equal(
		validateArchiveEntryNames([
			"ci-delivery/linux/",
			"ci-delivery/linux/artifact-manifest.json",
			"ci-delivery/linux/SHA256SUMS",
			"ci-delivery/linux/RimeCut.AppImage",
		]).length,
		4,
	);
	assert.throws(() =>
		validateArchiveEntryNames([
			"ci-delivery/linux/artifact-manifest.json",
			"unrelated.txt",
		]),
	);
	assert.throws(() =>
		validateArchiveEntryNames(["ci-delivery/linux/../../escape"]),
	);
});

test("rejects archive links and special entries before extraction", () => {
	const archiveRoot = mkdtempSync(
		join(tmpdir(), "rimecut-linux-archive-test-"),
	);
	const archive = join(archiveRoot, "symlink.zip");
	const name = Buffer.from("ci-delivery/linux/RimeCut.AppImage");
	const local = Buffer.alloc(30 + name.length);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt16LE(name.length, 26);
	name.copy(local, 30);
	const central = Buffer.alloc(46 + name.length);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE((3 << 8) | 20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt16LE(name.length, 28);
	central.writeUInt32LE((0o120777 * 0x10000) >>> 0, 38);
	name.copy(central, 46);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(1, 8);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(central.length, 12);
	end.writeUInt32LE(local.length, 16);
	writeFileSync(archive, Buffer.concat([local, central, end]));
	try {
		assert.throws(
			() => validateArchiveEntryTypes(inspectZipEntries(archive)),
			(error) =>
				error instanceof RunnerError &&
				error.category === "archive-inspection" &&
				/symlink/.test(error.message),
		);
	} finally {
		rmSync(archiveRoot, { recursive: true, force: true });
	}
	for (const type of [
		"symlink",
		"hardlink",
		"block-device",
		"character-device",
		"fifo",
		"socket",
		"special",
	]) {
		assert.throws(
			() =>
				validateArchiveEntryTypes([
					{ name: "ci-delivery/linux/", type: "directory" },
					{ name: "ci-delivery/linux/RimeCut.AppImage", type },
				]),
			(error) =>
				error instanceof RunnerError &&
				error.category === "archive-inspection" &&
				/entry type/.test(error.message),
		);
	}
	const source = readFileSync(
		new URL("./run-packaged-linux.mjs", import.meta.url),
		"utf8",
	);
	assert.ok(
		source.indexOf("validateZipEntries(input)") <
			source.indexOf('spawnSync("unzip", ["-q", input'),
		"archive type validation must run before extraction",
	);
});

test("runner contains no product rebuild or packaging command", () => {
	const source = readFileSync(
		new URL("./run-packaged-linux.mjs", import.meta.url),
		"utf8",
	);
	for (const forbidden of [
		/\bbuild:tauri\b/,
		/\btauri\s+build\b/,
		/\bcargo\s+build\b/,
		/\bbun\s+run\s+build\b/,
		/\bpackage-(?:linux|tauri)\b/,
	])
		assert.doesNotMatch(source, forbidden);
	assert.match(source, /ARTIFACT_SCRIPT/);
	assert.match(source, /\["install", "--frozen-lockfile"\]/);
});

test(
	"packaged fixture injection uses the runtime-gated native path contract",
	() => {
		const helperSource = readFileSync(
			new URL("./helpers/editor.ts", import.meta.url),
			"utf8",
		);
		const shimSource = readFileSync(
			new URL(
				"../../apps/tauri/src/shims/native-file-upload.ts",
				import.meta.url,
			),
			"utf8",
		);
		assert.match(helperSource, /getTestPlatform\(\) === "linux"/);
		assert.match(helperSource, /application\/x-rimecut-e2e-native-path/);
		assert.match(shimSource, /invoke<string>\("e2e_resolve_fixture"/);
		assert.doesNotMatch(shimSource, /VITE_RIMECUT_CAPTURE_MEDIA_ROOT/);
	},
);

test("environment validation reports the complete missing command set", () => {
	const present = new Set(["bun", "Xvfb", "dbus-daemon"]);
	const missing = missingRuntimeCommands((command) =>
		present.has(command) ? `/bin/${command}` : "",
	);
	assert.ok(missing.includes("xdpyinfo"));
	assert.ok(missing.includes("ffprobe"));
	assert.ok(missing.includes("ss"));
	assert.ok(missing.includes("xwd"));
	assert.ok(!missing.includes("Xvfb"));
});

test("runtime lifecycle keeps display, DBus, WebDriver, timeout, and diagnostics ownership explicit", () => {
	const source = readFileSync(
		new URL("./run-packaged-linux.mjs", import.meta.url),
		"utf8",
	);
	for (const expected of [
		'"-displayfd"',
		'"-nolisten"',
		'"--session"',
		'"--nofork"',
		"DBUS_SESSION_BUS_ADDRESS",
		"TAURI_WEBDRIVER_PORT",
		"RIMECUT_E2E_PORT",
		'RIMECUT_E2E_WEBDRIVER: "1"',
		"TIMEOUTS.webdriver",
		"TIMEOUTS.wdio",
		"stopOwnedGroup",
		"cleanup-status.json",
		"first-failure.json",
		"runner-failure.xml",
		"screenshots-and-page-state",
	])
		assert.ok(source.includes(expected), `runner must retain ${expected}`);
	assert.doesNotMatch(source, /pkill|killall|xhost\s*\+/);
});
test("packaged Linux runner keeps the current WebDriver contract", () => {
	const source = readFileSync(
		new URL("./run-packaged-linux.mjs", import.meta.url),
		"utf8",
	);
	const wdio = readFileSync(new URL("./wdio.conf.ts", import.meta.url), "utf8");
	assert.match(source, /RIMECUT_E2E_PACKAGED_LINUX/);
	assert.doesNotMatch(source, /BASE_URL:\s*["']http:\/\/tauri\.localhost/);
	assert.match(wdio, /baseUrl/);
	assert.match(wdio, /RIMECUT_E2E_PLATFORM/);
});


test("first failure is immutable", () => {
	const results = mkdtempSync(join(tmpdir(), "rimecut-linux-failure-test-"));
	try {
		const first = recordFirstFailure(
			results,
			new RunnerError("first", "image/environment", "preflight"),
			"ROOT_CREATED",
		);
		const second = recordFirstFailure(
			results,
			new RunnerError("second", "cleanup", "cleanup"),
			"ROOT_CREATED",
		);
		assert.equal(first.message, "first");
		assert.equal(second.message, "first");
		assert.equal(
			JSON.parse(readFileSync(join(results, "first-failure.json"), "utf8"))
				.classification,
			"image/environment",
		);
	} finally {
		rmSync(results, { recursive: true, force: true });
	}
});

test("pre-runtime failures still produce deterministic JUnit, page, and log evidence", () => {
	const results = mkdtempSync(
		join(tmpdir(), "rimecut-linux-diagnostics-test-"),
	);
	try {
		for (const child of [
			"junit",
			"screenshots-and-page-state",
			"default-startup",
			"runtime",
		])
			mkdirSync(join(results, child), { recursive: true });
		ensureFailureDiagnostics(results, {
			state: "ROOT_CREATED",
			classification: "image/environment",
			message: "ffprobe is missing",
			details: { missing: ["ffprobe"] },
		});
		assert.match(
			readFileSync(join(results, "junit/runner-failure.xml"), "utf8"),
			/image\/environment/,
		);
		assert.equal(
			JSON.parse(
				readFileSync(
					join(
						results,
						"screenshots-and-page-state/page-state-unavailable.json",
					),
					"utf8",
				),
			).available,
			false,
		);
		assert.match(
			readFileSync(join(results, "runtime/wdio.log"), "utf8"),
			/not started/,
		);
	} finally {
		rmSync(results, { recursive: true, force: true });
	}
});

test("rejects a successful loopback WebDriver status owned by a competing process", () => {
	const app = { pid: 100, pgid: 100, sid: 100, startTicks: "app-start" };
	const identities = new Map([
		[100, { ...app }],
		[200, { pid: 200, pgid: 200, sid: 200, startTicks: "competitor-start" }],
	]);
	const successfulStatus = JSON.parse('{"value":{"ready":true}}');
	assert.equal(successfulStatus.value.ready, true);
	assert.throws(
		() =>
			verifyWebdriverListenerOwnership(
				'LISTEN 0 128 127.0.0.1:4567 0.0.0.0:* users:(("other",pid=200,fd=7))',
				4567,
				app,
				(pid) => identities.get(pid) || null,
			),
		(error) =>
			error instanceof RunnerError &&
			error.category === "webdriver-security" &&
			/outside the owned App process group/.test(error.message),
	);
});

test("holds the selected loopback port reservation until each App launch", async () => {
	const reservation = await selectPort();
	const bind = () =>
		new Promise((resolveBind, rejectBind) => {
			const server = createNetServer();
			server.once("error", rejectBind);
			server.listen(
				{ host: "127.0.0.1", port: reservation.port, exclusive: true },
				() => resolveBind(server),
			);
		});
	await assert.rejects(bind, (error) => error.code === "EADDRINUSE");
	await reservation.release();
	const server = await bind();
	await new Promise((resolveClose, rejectClose) =>
		server.close((error) => (error ? rejectClose(error) : resolveClose())),
	);
});

test("refuses to signal a reused process group after leader identity mismatch", async () => {
	const record = {
		kind: "app",
		pid: 500,
		pgid: 500,
		sid: 500,
		startTicks: "original-start",
	};
	const reused = {
		pid: 500,
		pgid: 500,
		sid: 500,
		startTicks: "reused-start",
	};
	const signals = [];
	const actions = [];
	assert.equal(
		await stopOwnedGroup(record, actions, 0, 0, {
			readIdentity: () => reused,
			inspectGroup: () => [reused],
			signalGroup: (...args) => signals.push(args),
			wait: async () => {},
		}),
		false,
	);
	assert.deepEqual(signals, []);
	assert.ok(
		actions.some(
			(action) => action.action === "refused-unverified-process-group",
		),
	);
});

test("escalates a verified launcher group after its leader exits", async () => {
	const leader = {
		pid: 500,
		ppid: 1,
		pgid: 500,
		sid: 500,
		startTicks: "1000",
		executable: "/delivery/AppRun",
		command: "rimecut",
	};
	const child = {
		pid: 501,
		ppid: 500,
		pgid: 500,
		sid: 500,
		startTicks: "1001",
		executable: "/delivery/WebKitWebProcess",
		command: "WebKitWebProcess",
	};
	const record = { kind: "app", ...leader };
	const signals = [];
	const actions = [];
	let phase = "running";
	assert.equal(
		await stopOwnedGroup(record, actions, 0, 0, {
			readIdentity: (pid) =>
				pid === leader.pid && phase === "running" ? leader : null,
			inspectGroup: () => {
				if (phase === "running") return [leader, child];
				if (phase === "terminated") return [child];
				return [];
			},
			signalGroup: (_pgid, signal) => {
				signals.push(signal);
				phase = signal === "SIGTERM" ? "terminated" : "stopped";
			},
			wait: async () => {},
		}),
		true,
	);
	assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
	assert.deepEqual(
		record.verifiedMembers.map(({ pid }) => pid),
		[500, 501],
	);
	assert.ok(!actions.some((action) => action.action?.startsWith("refused-")));
});

test("refuses escalation when a verified launcher child identity changes", async () => {
	const leader = {
		pid: 600,
		ppid: 1,
		pgid: 600,
		sid: 600,
		startTicks: "2000",
		executable: "/delivery/AppRun",
		command: "rimecut",
	};
	const child = {
		pid: 601,
		ppid: 600,
		pgid: 600,
		sid: 600,
		startTicks: "2001",
		executable: "/delivery/WebKitWebProcess",
		command: "WebKitWebProcess",
	};
	const changedChild = { ...child, startTicks: "3001" };
	const signals = [];
	const actions = [];
	let terminated = false;
	assert.equal(
		await stopOwnedGroup({ kind: "app", ...leader }, actions, 0, 0, {
			readIdentity: (pid) =>
				pid === leader.pid && !terminated ? leader : null,
			inspectGroup: () => (terminated ? [changedChild] : [leader, child]),
			signalGroup: (_pgid, signal) => {
				signals.push(signal);
				terminated = true;
			},
			wait: async () => {},
		}),
		false,
	);
	assert.deepEqual(signals, ["SIGTERM"]);
	assert.ok(
		actions.some(
			(action) =>
				action.action === "refused-unverified-process-group" &&
				/after TERM/.test(action.reason),
		),
	);
});

test("treats ss header-only output as no WebDriver port residue", () => {
	let args;
	const probe = probeWebdriverPortResidue(4567, (_command, commandArgs) => {
		args = commandArgs;
		return {
			status: 0,
			stdout: "State Recv-Q Send-Q Local Address:Port Peer Address:Port\n",
		};
	});
	assert.ok(args.includes("-H"));
	assert.equal(probe.listening, false);
	assert.equal(probe.error, undefined);
});


test("signal cancellation blocks later resource creation and awaits one cleanup", async () => {
	let resourceCreations = 0;
	let cleanupCalls = 0;
	let cleanupCompleted = false;
	const firstSignals = [];
	const cancellation = createCancellationController((signal) =>
		firstSignals.push(signal),
	);
	await assert.rejects(
		async () => {
			try {
				await runGuarded(cancellation, async () => {
					cancellation.cancel("SIGTERM");
				});
				await runGuarded(cancellation, async () => {
					resourceCreations += 1;
				});
			} finally {
				const cleanup = () => {
					cleanupCalls += 1;
					cleanupCompleted = true;
					return 1;
				};
				await Promise.all([
					cancellation.cleanupOnce(cleanup),
					cancellation.cleanupOnce(cleanup),
				]);
			}
		},
		(error) => error instanceof RunnerError && error.category === "signal",
	);
	assert.deepEqual(firstSignals, ["SIGTERM"]);
	assert.equal(resourceCreations, 0);
	assert.equal(cleanupCalls, 1);
	assert.equal(cleanupCompleted, true);
});
