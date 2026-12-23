import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { env, platform } from "node:process";
import {
	ensureCoreWasmForInstall,
	ensurePinnedBun,
	runWithBun,
	shouldEnsureCoreWasmBeforeBunCommand,
} from "./with-bun.mjs";

const binaryName = platform === "win32" ? "bun.exe" : "bun";
function makeStage() {
	const cache = mkdtempSync(join(tmpdir(), "rimecut-with-bun-"));
	const packageBin = join(cache, "package", "bin");
	mkdirSync(packageBin, { recursive: true });
	writeFileSync(join(packageBin, binaryName), "fake-bun");
	const archive = buildBunArchive(cache);
	return { cache, archive };
}
function buildBunArchive(directory) {
	const result = spawnSync("tar", [
		"-czf",
		join(directory, "bun.tgz"),
		"-C",
		directory,
		"package",
	]);
	assert.equal(result.status, 0, "fixture tar failed");
	return readFileSync(join(directory, "bun.tgz"));
}

function withEnv(overrides, run) {
	const saved = {};
	for (const key of Object.keys(overrides)) {
		saved[key] = env[key];
		if (overrides[key] === undefined) delete env[key];
		else env[key] = overrides[key];
	}
	return run().finally(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete env[key];
			else env[key] = value;
		}
	});
}

test("falls back to the next default registry when the first is unreachable", async () => {
	const { cache, archive } = makeStage();
	const requestedUrls = [];
	await withEnv(
		{ RIMECUT_CI_TOOL_CACHE: cache, RIMECUT_BUN_REGISTRY: undefined },
		async () => {
			const fetchImpl = async (url) => {
				requestedUrls.push(url);
				if (url.startsWith("https://registry.npmmirror.com")) {
					throw new Error("Unable to connect");
				}
				return new Response(archive);
			};
			const binaryPath = await ensurePinnedBun({ fetchImpl, retryDelayMs: 0 });
			assert.equal(readFileSync(binaryPath, "utf8"), "fake-bun");
		},
	).finally(() => rmSync(cache, { recursive: true, force: true }));

	assert.ok(
		requestedUrls.some((url) => url.startsWith("https://registry.npmjs.org")),
		`expected an npmjs.org fallback attempt, got: ${requestedUrls.join(", ")}`,
	);
});

test("keeps an explicit RIMECUT_BUN_REGISTRY authoritative without fallback", async () => {
	const { cache } = makeStage();
	const requestedUrls = [];
	await withEnv(
		{
			RIMECUT_CI_TOOL_CACHE: cache,
			RIMECUT_BUN_REGISTRY: "https://registry.example.com",
		},
		async () => {
			const fetchImpl = async (url) => {
				requestedUrls.push(url);
				throw new Error("Unable to connect");
			};
			await assert.rejects(
				ensurePinnedBun({ fetchImpl, retryDelayMs: 0 }),
				/Unable to connect/,
			);
		},
	).finally(() => rmSync(cache, { recursive: true, force: true }));

	assert.ok(requestedUrls.length > 0);
	for (const url of requestedUrls) {
		assert.ok(
			url.startsWith("https://registry.example.com"),
			`unexpected fallback attempt: ${url}`,
		);
	}
});

test("prefers the configured CI package mirror in CI and authenticates with the job token", async () => {
	const { cache, archive } = makeStage();
	const requested = [];
	await withEnv(
		{
			RIMECUT_CI_TOOL_CACHE: cache,
			RIMECUT_BUN_REGISTRY: undefined,
			CI_API_V4_URL: "http://gitlab.test/api/v4",
			CI_PROJECT_ID: "146",
			CI_JOB_TOKEN: "job-token",
		},
		async () => {
			const fetchImpl = async (url, options = {}) => {
				requested.push({ url, token: options?.headers?.["JOB-TOKEN"] });
				if (url.includes("registry.npmmirror.com")) {
					throw new Error("Unable to connect");
				}
				if (url.includes("registry.npmjs.org")) {
					throw new Error("Unable to connect");
				}
				if (url.includes("/packages/generic/ci-bun-mirror/1.2.18/")) {
					assert.equal(
						url,
						`http://gitlab.test/api/v4/projects/146/packages/generic/ci-bun-mirror/1.2.18/bun-${platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : "linux"}-x64-1.2.18.tgz`,
						"mirror URL must use the flat generic-package layout",
					);
					assert.equal(options?.headers?.["JOB-TOKEN"], "job-token");
				}
				return new Response(archive);
			};
			const binaryPath = await ensurePinnedBun({ fetchImpl, retryDelayMs: 0 });
			assert.equal(readFileSync(binaryPath, "utf8"), "fake-bun");
		},
	).finally(() => rmSync(cache, { recursive: true, force: true }));

	assert.ok(
		requested[0].url.includes("/packages/generic/ci-bun-mirror/"),
		"the internal mirror must be tried first in CI",
	);
});

test("aborts a hanging download instead of waiting forever", async () => {
	const { cache } = makeStage();
	await withEnv(
		{ RIMECUT_CI_TOOL_CACHE: cache, RIMECUT_BUN_REGISTRY: undefined },
		async () => {
			const fetchImpl = (_url, { signal }) =>
				new Promise((_, reject) => {
					signal.addEventListener("abort", () =>
						reject(new Error("download timed out")),
					);
				});
			await assert.rejects(
				ensurePinnedBun({ fetchImpl, timeoutMs: 100, retryDelayMs: 0 }),
				/download timed out/,
			);
		},
	).finally(() => rmSync(cache, { recursive: true, force: true }));
});

test("retries when the response body stalls mid-download", async () => {
	const { cache, archive } = makeStage();
	await withEnv(
		{ RIMECUT_CI_TOOL_CACHE: cache, RIMECUT_BUN_REGISTRY: undefined },
		async () => {
			let calls = 0;
			const fetchImpl = async (_url, { signal }) => {
				calls += 1;
				if (calls === 1) {
					// Header succeeds, body stalls: only resolves the abort.
					return new Promise((resolve, reject) => {
						resolve(
							new Response(
								new ReadableStream({
									start(controller) {
										controller.enqueue(new Uint8Array([0x1f]));
										// never closes — body transfer hangs.
									},
								}),
							),
						);
						signal.addEventListener("abort", () =>
							reject(new Error("download timed out")),
						);
					});
				}
				return new Response(archive);
			};
			const binaryPath = await ensurePinnedBun({ fetchImpl, timeoutMs: 100 });
			assert.equal(readFileSync(binaryPath, "utf8"), "fake-bun");
			assert.equal(calls, 2);
		},
	).finally(() => rmSync(cache, { recursive: true, force: true }));
});

test("serves a cached binary without any network access", async () => {
	const { cache, archive } = makeStage();
	await withEnv(
		{ RIMECUT_CI_TOOL_CACHE: cache, RIMECUT_BUN_REGISTRY: undefined },
		async () => {
			const first = await ensurePinnedBun({
				fetchImpl: async () => new Response(archive),
			});
			const second = await ensurePinnedBun({
				fetchImpl: () => {
					throw new Error("network must not be touched on cache hit");
				},
			});
			assert.equal(second, first);
			assert.equal(readFileSync(second, "utf8"), "fake-bun");
		},
	).finally(() => rmSync(cache, { recursive: true, force: true }));
});

test("detects workspace bun install commands while ignoring non-workspace directories and other subcommands", () => {
	const repoRoot = mkdtempSync(join(tmpdir(), "rimecut-with-bun-root-"));
	try {
		assert.equal(
			shouldEnsureCoreWasmBeforeBunCommand("bun", ["install"], repoRoot),
			true,
		);
		assert.equal(
			shouldEnsureCoreWasmBeforeBunCommand(
				"bun",
				["install", "--frozen-lockfile"],
				repoRoot,
			),
			true,
		);
		assert.equal(
			shouldEnsureCoreWasmBeforeBunCommand(
				"bun",
				["i", "--frozen-lockfile"],
				repoRoot,
			),
			true,
		);
		assert.equal(
			shouldEnsureCoreWasmBeforeBunCommand(
				"bun",
				["--cwd", ".", "install", "--frozen-lockfile"],
				repoRoot,
			),
			true,
		);
		assert.equal(
			shouldEnsureCoreWasmBeforeBunCommand(
				"bun",
				["install", "--cwd", "apps/web", "--frozen-lockfile"],
				repoRoot,
			),
			true,
		);
		assert.equal(
			shouldEnsureCoreWasmBeforeBunCommand(
				"bun",
				["install", "--cwd=packages/api", "--frozen-lockfile"],
				repoRoot,
			),
			true,
		);
		assert.equal(
			shouldEnsureCoreWasmBeforeBunCommand(
				"bun",
				["--config", "./bunfig.toml", "install", "--frozen-lockfile"],
				repoRoot,
			),
			true,
		);

		assert.equal(
			shouldEnsureCoreWasmBeforeBunCommand(
				"bun",
				["install", "--cwd", "tests/ui_automation", "--frozen-lockfile"],
				repoRoot,
			),
			false,
		);
		assert.equal(
			shouldEnsureCoreWasmBeforeBunCommand(
				"bun",
				["install", "--cwd", join(tmpdir(), "external-plugin")],
				repoRoot,
			),
			false,
		);
		assert.equal(
			shouldEnsureCoreWasmBeforeBunCommand(
				"bun",
				["install", "--help"],
				repoRoot,
			),
			false,
		);
		assert.equal(
			shouldEnsureCoreWasmBeforeBunCommand(
				"bun",
				["install", "--cwd"],
				repoRoot,
			),
			false,
		);
		assert.equal(
			shouldEnsureCoreWasmBeforeBunCommand(
				"bun",
				["run", "typecheck"],
				repoRoot,
			),
			false,
		);
		assert.equal(
			shouldEnsureCoreWasmBeforeBunCommand(
				"node",
				["scripts/build-wasm.mjs"],
				repoRoot,
			),
			false,
		);
	} finally {
		rmSync(repoRoot, { recursive: true, force: true });
	}
});

test("ensureCoreWasmForInstall skips build:wasm when pkg exists and builds with --skip-install-refresh when missing", () => {
	const repoRoot = mkdtempSync(join(tmpdir(), "rimecut-with-bun-wasm-"));
	try {
		const pkgDir = join(repoRoot, "rust", "wasm", "pkg");
		const spawns = [];
		const spawnStub = (cmd, args, opts) => {
			spawns.push({ cmd, args, opts });
			return { status: 0 };
		};

		// Missing pkg -> auto-builds WASM with --skip-install-refresh.
		const missingResult = ensureCoreWasmForInstall({
			repoRoot,
			pkgDir,
			spawnSyncImpl: spawnStub,
			execPath: "node-test",
			log: () => {},
		});
		assert.deepEqual(missingResult, { built: true, skipped: false });
		assert.equal(spawns.length, 1);
		assert.equal(spawns[0].cmd, "node-test");
		assert.deepEqual(spawns[0].args, [
			join(repoRoot, "scripts", "build-wasm.mjs"),
			"--skip-install-refresh",
		]);

		// Present pkg -> skips build:wasm completely without spawning.
		mkdirSync(pkgDir, { recursive: true });
		writeFileSync(
			join(pkgDir, "package.json"),
			JSON.stringify({ name: "rimecut-wasm", version: "0.1.15" }),
		);
		writeFileSync(join(pkgDir, "rimecut_wasm.js"), "export {};");
		writeFileSync(
			join(pkgDir, "rimecut_wasm_bg.wasm"),
			Buffer.from([0x00, 0x61, 0x73, 0x6d]),
		);

		const existingResult = ensureCoreWasmForInstall({
			repoRoot,
			pkgDir,
			spawnSyncImpl: () => {
				throw new Error("build-wasm must not run when rust/wasm/pkg exists");
			},
			log: () => {},
		});
		assert.deepEqual(existingResult, { built: false, skipped: true });
	} finally {
		rmSync(repoRoot, { recursive: true, force: true });
	}
});

test("ensureCoreWasmForInstall surfaces clear prerequisite failure when core WASM build exits nonzero", () => {
	const repoRoot = mkdtempSync(join(tmpdir(), "rimecut-with-bun-wasm-fail-"));
	try {
		assert.throws(
			() =>
				ensureCoreWasmForInstall({
					repoRoot,
					spawnSyncImpl: () => ({ status: 1 }),
					log: () => {},
				}),
			/core WASM build failed[\s\S]*Rust \(wasm32-unknown-unknown\) and wasm-pack/,
		);
	} finally {
		rmSync(repoRoot, { recursive: true, force: true });
	}
});

test("runWithBun ensures core WASM before pinned bun install and aborts if WASM build fails", async () => {
	const repoRoot = mkdtempSync(join(tmpdir(), "rimecut-with-bun-run-"));
	try {
		const order = [];
		const status = await runWithBun(["bun", "install", "--frozen-lockfile"], {
			repoRoot,
			ensureCoreWasmImpl: () => {
				order.push("ensure-wasm");
			},
			ensurePinnedBunImpl: async () => {
				order.push("ensure-bun");
				return "/fake/bun";
			},
			spawnSyncImpl: (executable, args) => {
				order.push(`spawn:${executable}:${args.join(" ")}`);
				return { status: 0 };
			},
		});
		assert.equal(status, 0);
		assert.deepEqual(order, [
			"ensure-wasm",
			"ensure-bun",
			"spawn:/fake/bun:install --frozen-lockfile",
		]);

		// Non-workspace install skips ensureCoreWasmImpl.
		const externalOrder = [];
		await runWithBun(
			["bun", "install", "--cwd", "tests/ui_automation", "--frozen-lockfile"],
			{
				repoRoot,
				ensureCoreWasmImpl: () => {
					externalOrder.push("ensure-wasm");
				},
				ensurePinnedBunImpl: async () => {
					externalOrder.push("ensure-bun");
					return "/fake/bun";
				},
				spawnSyncImpl: () => {
					externalOrder.push("spawn");
					return { status: 0 };
				},
			},
		);
		assert.deepEqual(externalOrder, ["ensure-bun", "spawn"]);

		// Failed WASM build stops before resolving Bun or running install.
		let bunTouched = false;
		await assert.rejects(
			runWithBun(["bun", "install", "--frozen-lockfile"], {
				repoRoot,
				ensureCoreWasmImpl: () => {
					throw new Error("missing wasm-pack");
				},
				ensurePinnedBunImpl: async () => {
					bunTouched = true;
					return "/fake/bun";
				},
				spawnSyncImpl: () => {
					bunTouched = true;
					return { status: 0 };
				},
			}),
			/missing wasm-pack/,
		);
		assert.equal(bunTouched, false);
	} finally {
		rmSync(repoRoot, { recursive: true, force: true });
	}
});
