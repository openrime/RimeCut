import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildTauriEnvironment, hasTauriFeature } from "./build-tauri.mjs";
import { publicVersionSuffix } from "./desktop-release.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = Bun.YAML.parse(
	readFileSync(resolve(repositoryRoot, ".github/workflows/ci.yml"), "utf8"),
);

test("GitHub workflow uses read-only repository access", () => {
	assert.deepEqual(workflow.permissions, { contents: "read" });
	assert.deepEqual(workflow.on.push.branches, ["main"]);
	assert.deepEqual(workflow.on.pull_request.branches, ["main"]);
	assert.ok(Object.hasOwn(workflow.on, "workflow_dispatch"));
});

test("WASM producer uses the repository Cargo target layout expected by wasm-pack", () => {
	assert.equal(workflow.env.CARGO_TARGET_DIR, undefined);
	const build = workflow.jobs["build-wasm"];
	assert.equal(build["runs-on"], "ubuntu-24.04");
	assert.ok(
		build.steps.some((step) => step.run === "node scripts/build-wasm.mjs"),
	);
	const artifact = build.steps.find(
		(step) => step.uses === "actions/upload-artifact@v4",
	);
	assert.equal(artifact.with.path, "rust/wasm/pkg/");
	assert.equal(artifact.with["if-no-files-found"], "error");
});

test("public plugin build consumes WASM and uploads explicit generated paths", () => {
	const build = workflow.jobs["build-plugins"];
	assert.equal(build.needs, "build-wasm");
	assert.ok(
		build.steps.some(
			(step) =>
				step.run === "node scripts/with-bun.mjs bun run build:plugins:runtime",
		),
	);
	const artifact = build.steps.find(
		(step) =>
			step.uses === "actions/upload-artifact@v4" &&
			step.with.name === "public-plugins",
	);
	assert.ok(artifact.with.path.includes("packages/plugin-tracking/dist/"));
	assert.ok(!artifact.with.path.includes("packages/*/dist/"));
});

test("portable checks download both build artifacts before installation", () => {
	const job = workflow.jobs.portable;
	assert.deepEqual(job.needs, ["build-wasm", "build-plugins"]);
	const names = job.steps
		.filter((step) => step.uses === "actions/download-artifact@v4")
		.map((step) => step.with.name);
	assert.deepEqual(names, ["core-wasm", "public-plugins"]);
	assert.ok(
		job.steps.findIndex((step) =>
			step.run?.includes("bun install --frozen-lockfile"),
		) > 1,
	);
});

test("portable matrix retains separate lint, type, test and Web build gates", () => {
	assert.deepEqual(workflow.jobs.portable.strategy.matrix.task, [
		"lint",
		"typecheck",
		"test-ts",
		"build-web",
	]);
	const lint = workflow.jobs.portable.steps.find(
		(step) => step.if === "matrix.task == 'lint'",
	);
	assert.ok(lint.run.includes("scripts/lint-changed.mjs"));
	assert.ok(lint.run.includes("scripts/verify-api-package.mjs"));
	assert.ok(!lint.run.includes("bun run lint"));
	const portableSteps = workflow.jobs.portable.steps;
	assert.ok(
		portableSteps.some(
			(step) =>
				step.if === "matrix.task == 'build-web'" &&
				step.run?.includes("rustup target add wasm32-unknown-unknown"),
		),
	);
	assert.ok(
		portableSteps.some(
			(step) =>
				step.if === "matrix.task == 'build-web'" &&
				step.uses === "jetli/wasm-pack-action@v0.4.0",
		),
	);
	assert.ok(
		portableSteps.some(
			(step) =>
				step.if === "matrix.task == 'test-ts'" &&
				step.run?.includes(
					'apt-get update -o Dir::Etc::sourcelist="sources.list.d/ubuntu.sources" -o Dir::Etc::sourceparts="-" && sudo apt-get install --no-install-recommends -y ffmpeg',
				),
		),
	);
	assert.ok(
		portableSteps.some(
			(step) =>
				step.if === "matrix.task == 'test-ts'" &&
				step.run === "bun test --parallel=1 --timeout=30000",
		),
	);
	const rustLogicRun = workflow.jobs["test-rust-logic"].steps.at(-1).run;
	for (const crateName of [
		"time",
		"bridge",
		"rimecut-timeline",
		"rimecut-headless",
		"rimecut-plugin-api",
		"media-telemetry-parser",
		"scopes",
		"rimeflow-yolov8n",
		"gyro-stabilizer",
		"panorama-audio",
		"effects",
		"transitions",
		"masks",
	]) {
		assert.ok(
			rustLogicRun.includes(`-p ${crateName}`),
			`test-rust-logic must cover crate ${crateName}`,
		);
	}
	assert.ok(rustLogicRun.includes("cargo test --locked"));
	assert.ok(rustLogicRun.includes("--skip external_rust_consumer_"));
});

test("Tauri builds retain the WebDriver feature environment wrapper", () => {
	assert.equal(
		hasTauriFeature(["--features", "e2e-webdriver"], "e2e-webdriver"),
		true,
	);
	assert.equal(
		hasTauriFeature(["--features=e2e-webdriver"], "e2e-webdriver"),
		true,
	);
	assert.equal(
		buildTauriEnvironment(["--features", "e2e-webdriver"], {})
			.VITE_RIMECUT_E2E_WEBDRIVER,
		"1",
	);
});

test("ordinary E2E and performance remain disabled by request", () => {
	const e2e = workflow.jobs["e2e-web"];
	assert.deepEqual(e2e.needs, ["build-wasm", "build-plugins"]);
	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression.
	assert.equal(e2e.if, "${{ false }}");
	assert.equal(e2e["runs-on"], "ubuntu-24.04");
	assert.equal(e2e.env.RIMECUT_E2E_SOFTWARE_GPU, "1");
	assert.ok(
		e2e.steps.some(
			(step) => step.run === "node tests/ui_automation/run-web-core.mjs",
		),
	);
	const browser = e2e.steps.find((step) => step.id === "chrome");
	assert.equal(browser.with["chrome-version"], "152.0.7977.75");
	assert.equal(browser.with["install-chromedriver"], true);
	assert.ok(
		e2e.steps.some((step) =>
			step.run?.includes(
				'apt-get update -o Dir::Etc::sourcelist="sources.list.d/ubuntu.sources" -o Dir::Etc::sourceparts="-" && sudo apt-get install --no-install-recommends -y ffmpeg',
			),
		),
	);
	const sandbox = e2e.steps.find(
		(step) => step.name === "Allow the pinned Chrome sandbox on Ubuntu",
	);
	assert.ok(
		sandbox.run.includes('"$RIMECUT_CHROME_BINARY" flags=(unconfined)'),
	);
	assert.ok(sandbox.run.includes("userns,"));
	assert.ok(sandbox.run.includes("chrome-startup.log"));
	assert.ok(!sandbox.run.includes("--no-sandbox"));
	assert.ok(!sandbox.run.includes("sysctl"));
	const evidence = e2e.steps.find(
		(step) => step.uses === "actions/upload-artifact@v4",
	);
	assert.equal(evidence.if, "always()");
	assert.equal(evidence.with.path, "e2e-results/web/");
	// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression.
	assert.equal(workflow.jobs["performance-test"].if, "${{ false }}");
});

test("encoder probe is restricted to Apple Silicon macOS", () => {
	const probe = Bun.YAML.parse(
		readFileSync(
			resolve(repositoryRoot, ".github/workflows/windows-encoder-probe.yml"),
			"utf8",
		),
	);
	assert.equal(probe.jobs.probe["runs-on"], "macos-15");
	assert.deepEqual(Object.keys(probe.on), ["workflow_dispatch"]);
	assert.ok(
		probe.jobs.probe.steps.some(
			(step) =>
				step.name === "Record Apple Silicon hardware" &&
				step.run.includes('test "$(uname -m)" = arm64'),
		),
	);
});

test("desktop release platforms build independently and publish one shared release", () => {
	const windows = Bun.YAML.parse(
		readFileSync(
			resolve(repositoryRoot, ".github/workflows/windows-desktop-release.yml"),
			"utf8",
		),
	);
	const macos = Bun.YAML.parse(
		readFileSync(
			resolve(repositoryRoot, ".github/workflows/macos-desktop-release.yml"),
			"utf8",
		),
	);
	assert.deepEqual(Object.keys(windows.on), ["workflow_dispatch"]);
	assert.deepEqual(Object.keys(macos.on), ["workflow_dispatch"]);
	assert.equal(windows.on.workflow_dispatch?.inputs, undefined);
	assert.equal(macos.on.workflow_dispatch?.inputs, undefined);
	assert.equal(windows.jobs.build["runs-on"], "windows-latest");
	assert.equal(macos.jobs.build["runs-on"], "macos-15");
	assert.equal(windows.jobs.build.needs, "identity");
	assert.equal(macos.jobs.build.needs, "identity");
	assert.equal(windows.jobs.build.env.TAURI_SIGNING_PRIVATE_KEY, undefined);
	assert.equal(macos.jobs.build.env.TAURI_SIGNING_PRIVATE_KEY, undefined);
	assert.equal(
		windows.jobs.build.steps.at(-1).with.name,
		"desktop-windows-x86_64",
	);
	assert.equal(
		macos.jobs.build.steps.at(-1).with.name,
		"desktop-darwin-aarch64",
	);
	assert.ok(
		macos.jobs.build.steps.some((step) =>
			step.run?.includes("--target aarch64-apple-darwin --bundles dmg"),
		),
	);
	assert.ok(
		windows.jobs.build.steps.some((step) =>
			step.run?.includes("--target x86_64-pc-windows-msvc --bundles nsis"),
		),
	);
	assert.ok(
		macos.jobs.build.steps.some(
			(step) =>
				step.name === "Verify Apple Silicon release host" &&
				step.run.includes('test "$(uname -m)" = arm64'),
		),
	);
	for (const workflow of [windows, macos]) {
		assert.equal(workflow.concurrency["cancel-in-progress"], false);
		assert.equal(
			workflow.concurrency.group,
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression.
			"desktop-release-${{ github.sha }}",
		);
		assert.deepEqual(workflow.jobs.publish.needs, ["identity", "build"]);
		assert.equal(
			workflow.jobs.publish.steps[0].with.ref,
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression.
			"${{ github.sha }}",
		);
		assert.ok(
			workflow.jobs.publish.steps.some((step) =>
				step.run?.includes("gh release download"),
			),
		);
		assert.ok(
			workflow.jobs.publish.steps.some((step) =>
				step.run?.includes('--draft --target "$GITHUB_SHA"'),
			),
		);
		assert.ok(
			workflow.jobs.publish.steps.some((step) =>
				step.run?.includes("desktop-release.mjs manifest"),
			),
		);
	}
	assert.ok(!Object.hasOwn(windows.jobs.build, "strategy"));
	assert.ok(!Object.hasOwn(macos.jobs.build, "strategy"));
});

test("desktop release identity uses the selected commit time across platforms and time zones", () => {
	const commit = execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: repositoryRoot,
		encoding: "utf8",
	}).trim();
	const builtAt = Number(
		execFileSync("git", ["show", "-s", "--format=%ct", commit], {
			cwd: repositoryRoot,
			encoding: "utf8",
		}).trim(),
	);
	const pkg = JSON.parse(
		readFileSync(resolve(repositoryRoot, "package.json"), "utf8"),
	);
	const suffix = new Date(builtAt * 1000)
		.toISOString()
		.slice(0, 13)
		.replace("T", "-");
	const expected = `built-at=${builtAt}\nversion=${pkg.version}-${suffix}\n`;
	const directory = mkdtempSync(join(tmpdir(), "rimecut-release-identity-"));
	try {
		for (const platform of ["windows", "macos"]) {
			const release = Bun.YAML.parse(
				readFileSync(
					resolve(
						repositoryRoot,
						`.github/workflows/${platform}-desktop-release.yml`,
					),
					"utf8",
				),
			);
			const identity = release.jobs.identity.steps.find(
				(step) => step.id === "identity",
			);
			const source = identity.run.match(
				/node --input-type=module <<'NODE'\n([\s\S]*?)\nNODE/,
			)[1];
			for (const timezone of ["UTC", "Asia/Shanghai"]) {
				const output = join(
					directory,
					`${platform}-${timezone.replaceAll("/", "-")}`,
				);
				execFileSync("node", ["--input-type=module"], {
					cwd: repositoryRoot,
					input: source,
					env: {
						...process.env,
						GITHUB_SHA: commit,
						GITHUB_OUTPUT: output,
						RELEASE_HOUR: "1999-01-01-00",
						TZ: timezone,
					},
				});
				assert.equal(readFileSync(output, "utf8"), expected);
			}
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("each desktop publication publishes immediately with a platform-specific manifest and rejects missing or duplicate installers", () => {
	const bash =
		process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
	for (const [platform, extension] of [
		["windows", "exe"],
		["macos", "dmg"],
	]) {
		const release = Bun.YAML.parse(
			readFileSync(
				resolve(
					repositoryRoot,
					`.github/workflows/${platform}-desktop-release.yml`,
				),
				"utf8",
			),
		);
		const publish = release.jobs.publish.steps.find(
			(step) => step.shell === "bash",
		).run;
		for (const count of [1, 0, 2]) {
			const directory = mkdtempSync(join(tmpdir(), "rimecut-publish-"));
			try {
				const nested = `installer/.cargo-targets/release build/bundle/${platform}`;
				mkdirSync(join(directory, nested), { recursive: true });
				const version = `0.1.15-${publicVersionSuffix(1797076800)}`;
				const installerName =
					platform === "windows"
						? `RimeCut_${version}_x64-setup.exe`
						: `RimeCut_${version}_aarch64.dmg`;
				for (let index = 0; index < count; index++)
					writeFileSync(
						join(
							directory,
							nested,
							index === 0
								? installerName
								: installerName.replace(
										`.${extension}`,
										`-${index}.${extension}`,
									),
						),
						"installer",
					);
				const mock = `node() { command node "$RIMECUT_REPO_ROOT/scripts/desktop-release.mjs" manifest; }
				gh() {
				  case "$1 $2" in
				    "release view") return 1 ;;
				    "release create") printf '%s\n' created >> calls.log ;;
				    "release upload") test -f "$4" && printf 'upload %s\n' "$4" >> calls.log ;;
				    "release download") mkdir -p artifacts; cp "$(find installer -type f -name '*.${extension}' -print -quit)" artifacts/ ;;
				    "release edit") printf 'published %s\n' "$*" >> calls.log ;;
				    *) return 99 ;;
				  esac
				}
				`;
				const run = () => {
					try {
						return execFileSync(bash, ["-x", "-s"], {
							cwd: directory,
							input: mock + publish,
							encoding: "utf8",
							stdio: ["pipe", "pipe", "pipe"],
							env: {
								...process.env,
								TAG: "vtest",
								VERSION: version,
								RIMECUT_UPDATE_BUILT_AT: "1797076800",
								RIMECUT_REPO_ROOT: repositoryRoot,
								GITHUB_SHA: "test-commit",
							},
						});
					} catch (error) {
						throw new Error(error.stderr?.toString() || error.message);
					}
				};
				if (count === 1) {
					run();
					const calls = readFileSync(join(directory, "calls.log"), "utf8");
					assert.ok(calls.includes(`upload installer/`));
					assert.ok(calls.includes(`upload artifacts/latest.json`));
					assert.ok(calls.includes("published release edit"));
					const manifest = JSON.parse(
						readFileSync(join(directory, "artifacts/latest.json"), "utf8"),
					);
					assert.deepEqual(manifest.platforms, [
						platform === "windows" ? "windows-x86_64" : "darwin-aarch64",
					]);
					assert.ok(
						calls.indexOf("published release edit") >
							calls.indexOf("upload artifacts/latest.json"),
					);
				} else {
					assert.throws(run, /Expected exactly one .* installer/);
				}
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		}
	}
});
