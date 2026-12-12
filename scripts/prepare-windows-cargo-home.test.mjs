import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdtemp,
	mkdir,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { prepareWindowsCargoHome } from "./prepare-windows-cargo-home.mjs";
import { prepareCargoVendor } from "./prepare-cargo-vendor.mjs";
import { pathToFileURL } from "node:url";

test("job Cargo home ignores a poisoned machine registry while preserving cache files", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "rimecut-cargo-home-"));
	try {
		const originalHome = path.join(directory, "machine");
		await mkdir(path.join(originalHome, "registry"), { recursive: true });
		const poison =
			'[source.crates-io]\nreplace-with = "unavailable"\n[source.unavailable]\nregistry = "sparse+https://127.0.0.1:1/"\n[build]\nrustc = "rimecut-poisoned-compiler"\n';
		await writeFile(path.join(originalHome, "config.toml"), poison);
		await writeFile(
			path.join(originalHome, "registry", "retained"),
			"cache contents",
		);
		const env = {
			LOCALAPPDATA: directory,
			CI_JOB_ID: "123",
			CARGO_HOME: originalHome,
		};
		const home = await prepareWindowsCargoHome(env);
		assert.equal(
			await readFile(path.join(home, "config.toml"), "utf8"),
			await readFile(
				new URL("../ci/images/base/cargo-config.toml", import.meta.url),
				"utf8",
			),
		);
		assert.equal(
			await realpath(path.join(home, "registry")),
			await realpath(path.join(originalHome, "registry")),
		);
		assert.equal(
			await readFile(path.join(home, "registry", "retained"), "utf8"),
			"cache contents",
		);
		assert.equal(
			await readFile(path.join(originalHome, "config.toml"), "utf8"),
			poison,
		);
		assert.equal(await prepareWindowsCargoHome(env), home);
		const workspace = path.join(directory, "project");
		await mkdir(path.join(workspace, "src"), { recursive: true });
		await writeFile(
			path.join(workspace, "Cargo.toml"),
			'[package]\nname="cargo-home-probe"\nversion="0.1.0"\nedition="2021"\n',
		);
		await writeFile(path.join(workspace, "src", "lib.rs"), "");
		// Execute Cargo with each home: inherited machine compiler configuration
		// fails, while the job home compiles using the actual installed toolchain.
		assert.throws(
			() =>
				execFileSync("cargo", ["check", "--offline"], {
					cwd: workspace,
					env: { ...process.env, CARGO_HOME: originalHome },
					stdio: "pipe",
				}),
			/rimecut-poisoned-compiler/,
		);
		execFileSync("cargo", ["check", "--offline"], {
			cwd: workspace,
			env: { ...process.env, CARGO_HOME: home },
			stdio: "pipe",
		});
		const args = [
			"metadata",
			"--format-version",
			"1",
			"--no-deps",
			"--offline",
		];
		const metadata = JSON.parse(
			execFileSync("cargo", args, {
				cwd: workspace,
				env: { ...process.env, CARGO_HOME: home },
				encoding: "utf8",
			}),
		);
		assert.equal(metadata.packages[0].name, "cargo-home-probe");
		const second = await prepareWindowsCargoHome({ ...env, CI_JOB_ID: "124" });
		assert.notEqual(second, home);
		await writeFile(path.join(second, "config.toml"), poison);
		await assert.rejects(
			prepareWindowsCargoHome({ ...env, CI_JOB_ID: "124" }),
			/differs from the CI contract/,
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("Turbo build children retain the configured Cargo home and toolchain caches", async () => {
	const directory = await mkdtemp(path.join(tmpdir(), "rimecut-turbo-env-"));
	try {
		const config = JSON.parse(
			await readFile(new URL("../turbo.json", import.meta.url), "utf8"),
		);
		const turbo = path.resolve(
			new URL(
				"../node_modules/turbo/bin/turbo",
				import.meta.url,
			).pathname.replace(/^\/(\w:)/, "$1"),
		);
		await mkdir(path.join(directory, "packages", "probe"), { recursive: true });
		await writeFile(
			path.join(directory, "package.json"),
			JSON.stringify({
				name: "cargo-env-test",
				private: true,
				packageManager: "npm@10.0.0",
				workspaces: ["packages/*"],
			}),
		);
		await writeFile(
			path.join(directory, "package-lock.json"),
			JSON.stringify({
				name: "cargo-env-test",
				lockfileVersion: 3,
				packages: {
					"": { name: "cargo-env-test", workspaces: ["packages/*"] },
					"packages/probe": { name: "probe", version: "1.0.0" },
				},
			}),
		);
		await writeFile(
			path.join(directory, "turbo.json"),
			JSON.stringify({
				globalPassThroughEnv: config.globalPassThroughEnv,
				tasks: { build: { cache: false } },
			}),
		);
		await writeFile(
			path.join(directory, "packages", "probe", "package.json"),
			JSON.stringify({
				name: "probe",
				version: "1.0.0",
				scripts: { build: "node check.cjs" },
			}),
		);
		await writeFile(
			path.join(directory, "packages", "probe", "check.cjs"),
			"const assert=require('node:assert/strict'); for(const key of ['CARGO_HOME','RUSTUP_HOME','RUSTC_WRAPPER','SCCACHE_DIR','RIMECUT_CI_TOOL_CACHE']) assert.equal(process.env[key], 'probe-'+key); console.log('cargo-env-reached-child');",
		);
		const env = { ...process.env, TURBO_TELEMETRY_DISABLED: "1" };
		for (const key of [
			"CARGO_HOME",
			"RUSTUP_HOME",
			"RUSTC_WRAPPER",
			"SCCACHE_DIR",
			"RIMECUT_CI_TOOL_CACHE",
		])
			env[key] = `probe-${key}`;
		const output = execFileSync(
			process.execPath,
			[turbo, "run", "build", "--env-mode=strict"],
			{
				cwd: directory,
				env,
				encoding: "utf8",
				timeout: 20000,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		assert.match(output, /cargo-env-reached-child/);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("rejects a job id that could escape the cache root", async () => {
	await assert.rejects(
		prepareWindowsCargoHome({ LOCALAPPDATA: tmpdir(), CI_JOB_ID: "../other" }),
		/numeric CI_JOB_ID/,
	);
});

test("same-pipeline vendored source compiles offline and rejects changed source or provenance", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "rimecut-vendor-check-"));
	try {
		const artifact = path.join(root, "ci-results", "cargo-source");
		const vendor = path.join(artifact, "vendor");
		const crate = path.join(vendor, "probe-dependency-1.0.0");
		await mkdir(path.join(crate, "src"), { recursive: true });
		await mkdir(path.join(root, "src"), { recursive: true });
		const files = {
			"Cargo.toml":
				'[package]\nname="probe-dependency"\nversion="1.0.0"\nedition="2021"\n',
			"src/lib.rs": "pub const VALUE:u32=42;\n",
		};
		for (const [name, contents] of Object.entries(files))
			await writeFile(path.join(crate, name), contents);
		await writeFile(
			path.join(crate, ".cargo-checksum.json"),
			JSON.stringify({
				package: "a".repeat(64),
				files: Object.fromEntries(
					Object.entries(files).map(([name, contents]) => [
						name,
						createHash("sha256").update(contents).digest("hex"),
					]),
				),
			}),
		);
		await writeFile(
			path.join(root, "Cargo.toml"),
			'[package]\nname="vendor-consumer"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nprobe-dependency="=1.0.0"\n[workspace]\n',
		);
		await writeFile(
			path.join(root, "src", "lib.rs"),
			"pub use probe_dependency::VALUE;\n",
		);
		const initialHome = path.join(root, "initial-home");
		await mkdir(initialHome);
		await writeFile(
			path.join(initialHome, "config.toml"),
			`[source.crates-io]\nreplace-with="vendor"\n[source.vendor]\ndirectory=${JSON.stringify(vendor.replaceAll("\\", "/"))}\n`,
		);
		execFileSync("cargo", ["generate-lockfile", "--offline"], {
			cwd: root,
			env: { ...process.env, CARGO_HOME: initialHome },
			stdio: "pipe",
		});
		const manifest = {
			version: 1,
			commit: "abc",
			pipeline: "77",
			lockSha256: createHash("sha256")
				.update(await readFile(path.join(root, "Cargo.lock")))
				.digest("hex"),
			sourceConfigSha256: createHash("sha256")
				.update(await readFile(path.join(initialHome, "config.toml")))
				.digest("hex"),
		};
		await writeFile(
			path.join(artifact, "source-config.toml"),
			await readFile(path.join(initialHome, "config.toml")),
		);
		await writeFile(
			path.join(artifact, "manifest.json"),
			JSON.stringify(manifest),
		);
		const env = {
			...process.env,
			LOCALAPPDATA: root,
			CARGO_HOME: initialHome,
			CI_PROJECT_DIR: root,
			CI_PIPELINE_ID: "77",
			CI_COMMIT_SHA: "abc",
			CI_JOB_ID: "123",
			RIMECUT_REQUIRE_CARGO_VENDOR: "1",
			RUSTC_WRAPPER: "",
			CARGO_BUILD_RUSTC_WRAPPER: "",
		};
		const home = await prepareWindowsCargoHome(env);
		execFileSync("cargo", ["check", "--locked"], {
			cwd: root,
			env: { ...env, CARGO_HOME: home },
			stdio: "pipe",
		});
		await writeFile(
			path.join(crate, "src", "lib.rs"),
			"pub const VALUE:u32=7;\n",
		);
		assert.throws(
			() =>
				execFileSync(
					"cargo",
					[
						"check",
						"--locked",
						"--target-dir",
						path.join(root, "verify-tampered-source"),
					],
					{
						cwd: root,
						env: { ...env, CARGO_HOME: home },
						stdio: "pipe",
					},
				),
			/checksum|changed between/,
		);
		await writeFile(
			path.join(artifact, "manifest.json"),
			JSON.stringify({ ...manifest, pipeline: "78" }),
		);
		await assert.rejects(
			prepareWindowsCargoHome(env),
			/provenance or lock mismatch/,
		);
		await writeFile(
			path.join(artifact, "manifest.json"),
			JSON.stringify(manifest),
		);
		await writeFile(path.join(root, "Cargo.lock"), "changed lock");
		await assert.rejects(
			prepareWindowsCargoHome(env),
			/provenance or lock mismatch/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("standard Cargo vendor producer records the lock and pipeline identity", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "rimecut-vendor-producer-"));
	try {
		const dependency = path.join(root, "git-dependency");
		await mkdir(path.join(dependency, "src"), { recursive: true });
		await writeFile(
			path.join(dependency, "Cargo.toml"),
			'[package]\nname="git-dependency"\nversion="0.1.0"\nedition="2021"\n[workspace]\n',
		);
		await writeFile(
			path.join(dependency, "src", "lib.rs"),
			"pub const VALUE:u32=42;",
		);
		const git = (...args) =>
			execFileSync("git", args, {
				cwd: dependency,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
		git("init");
		git("add", ".");
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"commit",
			"-m",
			"fixture",
		);
		const rev = git("rev-parse", "HEAD").trim();
		await mkdir(path.join(root, "src"));
		await writeFile(
			path.join(root, "Cargo.toml"),
			`[package]\nname="vendor-producer"\nversion="0.1.0"\nedition="2021"\n[dependencies]\ngit-dependency={git=${JSON.stringify(pathToFileURL(dependency).href)},rev=${JSON.stringify(rev)}}\n[workspace]\n`,
		);
		await writeFile(path.join(root, "src", "lib.rs"), "");
		execFileSync("cargo", ["generate-lockfile"], {
			cwd: root,
			stdio: "pipe",
		});
		await prepareCargoVendor(root, {
			...process.env,
			CI_COMMIT_SHA: "abc",
			CI_PIPELINE_ID: "77",
		});
		const manifest = JSON.parse(
			await readFile(
				path.join(root, "ci-results", "cargo-source", "manifest.json"),
				"utf8",
			),
		);
		assert.equal(manifest.commit, "abc");
		assert.equal(manifest.pipeline, "77");
		assert.equal(
			manifest.lockSha256,
			createHash("sha256")
				.update(await readFile(path.join(root, "Cargo.lock")))
				.digest("hex"),
		);
		const env = {
			...process.env,
			LOCALAPPDATA: root,
			CARGO_HOME: path.join(root, "empty-cache"),
			CI_PROJECT_DIR: root,
			CI_JOB_ID: "999",
			CI_PIPELINE_ID: "77",
			CI_COMMIT_SHA: "abc",
			RIMECUT_REQUIRE_CARGO_VENDOR: "1",
			RUSTC_WRAPPER: "",
			CARGO_BUILD_RUSTC_WRAPPER: "",
		};
		const home = await prepareWindowsCargoHome(env);
		// An empty Git cache must still build entirely from cargo vendor's
		// generated fixed-revision source replacements.
		execFileSync("cargo", ["check", "--locked", "--offline"], {
			cwd: root,
			env: { ...env, CARGO_HOME: home },
			stdio: "pipe",
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
