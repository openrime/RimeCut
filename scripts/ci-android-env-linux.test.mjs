import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import nodeTest from "node:test";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const environmentScript = join(repoRoot, "scripts", "ci-android-env-linux.sh");

// These fixtures execute POSIX paths, executable bits and PATH separators.
const test = process.platform === "linux" ? nodeTest : nodeTest.skip;

async function runFetch(
	results,
	mirrorUrl = "",
	{
		corruptCall = "",
		createCacheCall = "",
		reportMissingObjectCall = "",
		reportUnavailableCall = "",
		sleepCall = "",
		sleepSeconds = "1",
		githubTimeout = "90",
		mirrorTimeout = "600",
	} = {},
) {
	const directory = await mkdtemp(join(tmpdir(), "rimecut-android-fetch-"));
	const binDirectory = join(directory, "bin");
	const tracePath = join(directory, "cargo.trace");
	const countPath = join(directory, "cargo.count");
	const manifestPath = join(directory, "Cargo.toml");
	await mkdir(binDirectory);
	await writeFile(manifestPath, "[workspace]\n");
	await writeFile(
		join(binDirectory, "cargo"),
		`#!/usr/bin/env bash
set -u
count=0
[[ ! -f "\${FAKE_CARGO_COUNT}" ]] || count="$(wc -l <"\${FAKE_CARGO_COUNT}")"
result="$(printf '%s' "\${FAKE_CARGO_RESULTS}" | cut -d, -f"$((count + 1))")"
resolved_url="$(git ls-remote --get-url https://github.com/example/dependency.git)"
cache_present=no
[[ ! -d "\${CARGO_HOME}/git/db/example-dependency-deadbeef" ]] || cache_present=yes
printf '%s|offline=%s|url=%s|cache=%s\n' "$*" "\${CARGO_NET_OFFLINE:-}" "\${resolved_url}" "$cache_present" >>"\${FAKE_CARGO_TRACE}"
printf 'call\n' >>"\${FAKE_CARGO_COUNT}"
if [[ "\${FAKE_CARGO_CORRUPT_CALL:-}" == "$((count + 1))" ]]; then
  work="\${FAKE_CARGO_ROOT}/corrupt-work"
  database="\${CARGO_HOME}/git/db/example-dependency-deadbeef"
  checkout="\${CARGO_HOME}/git/checkouts/example-dependency-deadbeef/revision"
  mkdir -p "$work" "$(dirname "$database")" "$checkout"
  git -C "$work" init -q
  git -C "$work" config user.name CI
  git -C "$work" config user.email ci@example.invalid
  printf 'required object\n' >"$work/model.bin"
  git -C "$work" add model.bin
  git -C "$work" commit -qm fixture
  blob="$(git -C "$work" rev-parse HEAD:model.bin)"
  git clone -q --bare "$work" "$database"
  rm -f "$database/objects/\${blob:0:2}/\${blob:2}"
fi
if [[ "\${FAKE_CARGO_CREATE_CACHE_CALL:-}" == "$((count + 1))" ]]; then
  work="\${FAKE_CARGO_ROOT}/created-work-$((count + 1))"
  database="\${CARGO_HOME}/git/db/example-dependency-deadbeef"
  checkout="\${CARGO_HOME}/git/checkouts/example-dependency-deadbeef/revision"
  mkdir -p "$work" "$(dirname "$database")" "$checkout"
  git -C "$work" init -q
  git -C "$work" config user.name CI
  git -C "$work" config user.email ci@example.invalid
  printf 'partial fetch\n' >"$work/model.bin"
  git -C "$work" add model.bin
  git -C "$work" commit -qm fixture
  git clone -q --bare "$work" "$database"
fi
if [[ "\${FAKE_CARGO_REPORT_MISSING_OBJECT_CALL:-}" == "$((count + 1))" ]]; then
  work="\${FAKE_CARGO_ROOT}/healthy-work"
  database="\${CARGO_HOME}/git/db/example-dependency-deadbeef"
  checkout="\${CARGO_HOME}/git/checkouts/example-dependency-deadbeef/revision"
  mkdir -p "$work" "$(dirname "$database")" "$checkout"
  git -C "$work" init -q
  git -C "$work" config user.name CI
  git -C "$work" config user.email ci@example.invalid
  printf 'complete object\n' >"$work/model.bin"
  git -C "$work" add model.bin
  git -C "$work" commit -qm fixture
  git clone -q --bare "$work" "$database"
  printf '%s\n' \
    'unable to update https://github.com/example/example-dependency?branch=main#deadbeef' \
    'object not found - no match for id (missing); class=Odb (9)' >&2
fi
if [[ "\${FAKE_CARGO_REPORT_UNAVAILABLE_CALL:-}" == "$((count + 1))" ]]; then
  printf '%s\n' \
    'unable to update https://github.com/example/example-dependency?branch=main#deadbeef' \
    "can't checkout from 'https://github.com/example/example-dependency': you are in the offline mode (--offline)" >&2
fi
if [[ "\${FAKE_CARGO_SLEEP_CALL:-}" == "$((count + 1))" ]]; then
  sleep "\${FAKE_CARGO_SLEEP_SECONDS}"
fi
exit "\${result}"
`,
		{ mode: 0o755 },
	);

	const result = spawnSync(
		"bash",
		[
			"-c",
			`source "$1"; ci_android_fetch_rust_dependencies "$2"; printf 'final_offline=%s\\n' "$CARGO_NET_OFFLINE"`,
			"bash",
			environmentScript,
			manifestPath,
		],
		{
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${binDirectory}:${process.env.PATH}`,
				BUN_INSTALL_CACHE_DIR: join(directory, "bun"),
				CARGO_HOME: join(directory, "cargo"),
				FAKE_CARGO_COUNT: countPath,
				FAKE_CARGO_CORRUPT_CALL: corruptCall,
				FAKE_CARGO_CREATE_CACHE_CALL: createCacheCall,
				FAKE_CARGO_ROOT: directory,
				FAKE_CARGO_REPORT_MISSING_OBJECT_CALL: reportMissingObjectCall,
				FAKE_CARGO_REPORT_UNAVAILABLE_CALL: reportUnavailableCall,
				FAKE_CARGO_RESULTS: results,
				FAKE_CARGO_SLEEP_CALL: sleepCall,
				FAKE_CARGO_SLEEP_SECONDS: sleepSeconds,
				FAKE_CARGO_TRACE: tracePath,
				GRADLE_USER_HOME: join(directory, "gradle"),
				RIMECUT_GIT_MIRROR_URL: mirrorUrl,
				RIMECUT_GITHUB_FETCH_TIMEOUT_SECONDS: githubTimeout,
				RIMECUT_GIT_MIRROR_FETCH_TIMEOUT_SECONDS: mirrorTimeout,
				RUSTC_WRAPPER: "/bin/true",
				SCCACHE_DIR: join(directory, "sccache"),
			},
		},
	);

	let trace = "";
	try {
		trace = await readFile(tracePath, "utf8");
	} catch {
		// A missing trace is asserted by each test through the expected call count.
	}
	await rm(directory, { recursive: true, force: true });
	return { ...result, trace: trace.trim().split("\n").filter(Boolean) };
}

test("uses the persistent Cargo cache before either remote", async () => {
	const result = await runFetch("0", "git://git-mirror.example.invalid:9418/");
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.trace.length, 1);
	assert.match(result.trace[0], /--offline/);
	assert.match(result.trace[0], /offline=true/);
	assert.match(result.trace[0], /url=https:\/\/github\.com\//);
	assert.match(result.stdout, /final_offline=true/);
});

test("can prefetch a complete workspace lockfile without a target filter", async () => {
	const directory = await mkdtemp(join(tmpdir(), "rimecut-complete-fetch-"));
	const binDirectory = join(directory, "bin");
	const tracePath = join(directory, "cargo.trace");
	const manifestPath = join(directory, "Cargo.toml");
	await mkdir(binDirectory);
	await writeFile(manifestPath, "[workspace]\n");
	await writeFile(
		join(binDirectory, "cargo"),
		`#!/usr/bin/env bash
printf '%s\n' "$*" >>"${tracePath}"
exit 0
`,
		{ mode: 0o755 },
	);
	const result = spawnSync(
		"bash",
		[
			"-c",
			`source "$1"; ci_fetch_rust_dependencies "$2" "" complete-fetch`,
			"bash",
			join(repoRoot, "scripts", "ci-rust-fetch-linux.sh"),
			manifestPath,
		],
		{
			encoding: "utf8",
			env: { ...process.env, PATH: `${binDirectory}:${process.env.PATH}` },
		},
	);
	const trace = await readFile(tracePath, "utf8");
	await rm(directory, { recursive: true, force: true });
	assert.equal(result.status, 0, result.stderr);
	assert.match(trace, /fetch --manifest-path/);
	assert.doesNotMatch(trace, /--target/);
});

test("uses GitHub when the Cargo cache is incomplete", async () => {
	const result = await runFetch(
		"1,0,0",
		"git://git-mirror.example.invalid:9418/",
	);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.trace.length, 3);
	assert.doesNotMatch(result.trace[1], /--offline/);
	assert.match(result.trace[1], /offline=false/);
	assert.match(result.trace[1], /url=https:\/\/github\.com\//);
	assert.match(result.trace[2], /--offline/);
	assert.match(result.stdout, /fetched from GitHub/);
});

test("quarantines a repository when the initial offline check reports a missing object", async () => {
	const result = await runFetch(
		"1,0,0",
		"git://git-mirror.example.invalid:9418/",
		{
			reportMissingObjectCall: "1",
		},
	);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.trace.length, 3);
	assert.match(result.trace[1], /cache=no/);
	assert.match(result.stdout, /quarantined 1 corrupt Cargo Git cache/);
	assert.match(result.stdout, /fetched from GitHub/);
});

test("discards a partial GitHub retry before fetching a known-corrupt repository from the mirror", async () => {
	const result = await runFetch(
		"1,1,0,0",
		"git://git-mirror.example.invalid:9418/",
		{
			createCacheCall: "2",
			reportMissingObjectCall: "1",
		},
	);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.trace.length, 4);
	assert.match(result.trace[1], /cache=no/);
	assert.match(result.trace[2], /cache=no/);
	assert.match(result.stdout, /quarantined 1 corrupt Cargo Git cache/);
	assert.match(
		result.stdout,
		/fetched from git:\/\/git-mirror\.example\.invalid:9418\//,
	);
});

test("discards a partial GitHub retry before fetching a cold repository from the mirror", async () => {
	const result = await runFetch(
		"1,1,0,0",
		"git://git-mirror.example.invalid:9418/",
		{
			createCacheCall: "2",
			reportUnavailableCall: "1",
		},
	);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.trace.length, 4);
	assert.match(result.trace[1], /cache=no/);
	assert.match(result.trace[2], /cache=no/);
	assert.match(result.stdout, /quarantined 1 corrupt Cargo Git cache/);
	assert.match(
		result.stdout,
		/fetched from git:\/\/git-mirror\.example\.invalid:9418\//,
	);
});

test("falls back to the mirror only after GitHub fails", async () => {
	const result = await runFetch(
		"1,1,0,0",
		"git://git-mirror.example.invalid:9418",
	);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.trace.length, 4);
	assert.match(
		result.trace[2],
		/url=git:\/\/git-mirror\.example\.invalid:9418\/example\/dependency\.git/,
	);
	assert.match(result.trace[3], /--offline/);
	assert.match(
		result.stdout,
		/fetched from git:\/\/git-mirror\.example\.invalid:9418\//,
	);
	assert.match(result.stdout, /final_offline=true/);
});

test("falls back to the mirror when the GitHub fetch times out", async () => {
	const result = await runFetch(
		"1,0,0,0",
		"git://git-mirror.example.invalid:9418/",
		{
			sleepCall: "2",
			sleepSeconds: "2",
			githubTimeout: "1",
		},
	);
	assert.equal(result.status, 0, result.stderr);
	assert.ok(result.trace.length >= 2);
	assert.ok(
		result.trace.some((entry) =>
			/url=git:\/\/git-mirror\.example\.invalid:9418\/example\/dependency\.git/.test(
				entry,
			),
		),
	);
	assert.match(result.stdout, /GitHub dependency fetch failed; trying/);
});

test("bounds a stalled mirror fetch independently of the job timeout", {
	skip:
		process.platform === "win32"
			? "GNU timeout cannot terminate Git Bash child processes reliably"
			: false,
}, async () => {
	const result = await runFetch(
		"1,1,0",
		"git://git-mirror.example.invalid:9418/",
		{
			sleepCall: "3",
			sleepSeconds: "1",
			mirrorTimeout: "0.05",
		},
	);
	assert.equal(result.status, 124);
	assert.equal(result.trace.length, 3);
	assert.match(
		result.trace[2],
		/url=git:\/\/git-mirror\.example\.invalid:9418\/example\/dependency\.git/,
	);
	assert.match(result.stderr, /failed from both GitHub and git:\/\//);
});

test("wraps mirror fetches with the dedicated timeout", async () => {
	const script = await readFile(
		join(repoRoot, "scripts", "ci-rust-fetch-linux.sh"),
		"utf8",
	);
	assert.match(
		script,
		/timeout --signal=TERM --kill-after=10s "\$\{mirror_timeout\}"/,
	);
});

test("quarantines a corrupt GitHub cache before the mirror retry", async () => {
	const result = await runFetch(
		"1,1,0,0",
		"git://git-mirror.example.invalid:9418/",
		{
			reportMissingObjectCall: "2",
		},
	);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.trace.length, 4);
	assert.match(result.trace[2], /cache=no/);
	assert.match(result.stdout, /quarantined 1 corrupt Cargo Git cache/);
	assert.match(
		result.trace[2],
		/url=git:\/\/git-mirror\.example\.invalid:9418\/example\/dependency\.git/,
	);
});

test("captures a missing object reported by the post-fetch offline check", async () => {
	const result = await runFetch(
		"1,0,1,0,0",
		"git://git-mirror.example.invalid:9418/",
		{
			reportMissingObjectCall: "3",
		},
	);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.trace.length, 5);
	assert.match(result.trace[3], /cache=no/);
	assert.match(result.stdout, /quarantined 1 corrupt Cargo Git cache/);
	assert.match(
		result.stdout,
		/fetched from git:\/\/git-mirror\.example\.invalid:9418\//,
	);
});

test("fails clearly when GitHub and the mirror both fail", async () => {
	const result = await runFetch(
		"1,1,7",
		"git://git-mirror.example.invalid:9418/",
	);
	assert.equal(result.status, 7);
	assert.equal(result.trace.length, 3);
	assert.match(
		result.stderr,
		/failed from both GitHub and git:\/\/git-mirror\.example\.invalid:9418\//,
	);
});

test("fails clearly when GitHub fails without a configured mirror", async () => {
	const result = await runFetch("1,1");
	assert.equal(result.status, 1);
	assert.equal(result.trace.length, 2);
	assert.match(result.stderr, /RIMECUT_GIT_MIRROR_URL is empty/);
});
