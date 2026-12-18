import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const hookPath = path.join(
	repositoryRoot,
	"apps/tauri/src-tauri/windows/installer-hooks.nsh",
);
const compiler =
	process.env.RIMECUT_NSIS_MAKENSIS ??
	path.join(process.env.LOCALAPPDATA ?? "", "tauri", "NSIS", "makensis.exe");
const canRun = process.platform === "win32" && existsSync(compiler);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const literal = (value) => `'${value.replaceAll("'", "''")}'`;
const nsisPath = (value) => value.replaceAll("$", "$$").replaceAll('"', '$\\"');
let root;
let installer;

test("Tauri includes the replacement readiness hook in its NSIS package", () => {
	const config = JSON.parse(
		readFileSync(
			path.join(repositoryRoot, "apps/tauri/src-tauri/tauri.conf.json"),
			"utf8",
		),
	);
	expect(config.bundle.windows.nsis.installerHooks).toBe(
		"windows/installer-hooks.nsh",
	);
});

beforeAll(async () => {
	if (!canRun) return;
	root = await mkdtemp(path.join(tmpdir(), "rimecut-nsis-lock-' "));
	installer = path.join(root, "setup.exe");
	const payload = path.join(root, "payload.bin");
	await writeFile(payload, "replacement executable");
	const source = path.join(root, "installer.nsi");
	const include = existsSync(hookPath)
		? `!include "${nsisPath(hookPath)}"`
		: "";
	// A minimal real NSIS copy operation isolates the production hook from shell/registry changes.
	await writeFile(
		source,
		`Unicode true
!include "LogicLib.nsh"
!define MAINBINARYNAME "RimeCut"
!define PRODUCTNAME "RimeCut"
!macro CheckIfAppIsRunning executableName productName
    FileOpen $0 "$INSTDIR\\process-checked.txt" w
    FileClose $0
!macroend
${include}
Name "RimeCut replacement regression"
OutFile "${nsisPath(installer)}"
RequestExecutionLevel user
Page instfiles
Section
    SetOutPath $INSTDIR
    !ifmacrodef NSIS_HOOK_PREINSTALL
        !insertmacro NSIS_HOOK_PREINSTALL
    !endif
    ClearErrors
    SetOverwrite on
    File /oname=RimeCut.exe "${nsisPath(payload)}"
    IfErrors copy_failed copy_succeeded
    copy_failed:
        SetErrorLevel 21
        Quit
    copy_succeeded:
    FileOpen $0 "$INSTDIR\\installed.txt" w
    FileClose $0
SectionEnd
`,
	);
	const result = spawnSync(compiler, ["/V2", source], {
		windowsHide: true,
		encoding: "utf8",
		timeout: 20000,
	});
	expect(result.status, result.stdout + result.stderr).toBe(0);
}, 30000);

afterAll(async () => {
	if (root) await rm(root, { recursive: true, force: true });
});

async function waitFor(file, child) {
	const deadline = Date.now() + 10000;
	while (!existsSync(file) && child.exitCode === null && Date.now() < deadline)
		await sleep(50);
	expect(
		existsSync(file),
		`Expected ${file}; child exited ${child.exitCode}`,
	).toBe(true);
}

async function exited(child, timeout = 15000) {
	const deadline = Date.now() + timeout;
	while (
		child.exitCode === null &&
		child.signalCode === null &&
		Date.now() < deadline
	)
		await sleep(50);
	if (child.exitCode === null && child.signalCode === null)
		throw new Error("Installer did not exit within the test bound");
	return child.exitCode;
}

for (const mode of ["transient-lock", "persistent-lock", "fresh-install"]) {
	test.skipIf(!canRun)(
		`NSIS ${mode}: automatic replacement waits for writability or fails before copying`,
		async () => {
			const directory = path.join(root, mode);
			await mkdir(directory);
			const executable = path.join(directory, "RimeCut.exe");
			const locked = path.join(directory, "locked.txt");
			const release = path.join(directory, "release.txt");
			const lockScript = path.join(directory, "hold.ps1");
			if (mode !== "fresh-install")
				await writeFile(executable, "original executable");
			await writeFile(
				lockScript,
				`$ErrorActionPreference='Stop'
$file=[IO.File]::Open(${literal(executable)},[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
try {
    [IO.File]::WriteAllText(${literal(locked)}, 'ready')
    while (-not (Test-Path -LiteralPath ${literal(release)})) { Start-Sleep -Milliseconds 50 }
} finally { $file.Dispose() }
`,
			);
			const holder =
				mode === "fresh-install"
					? null
					: spawn(
							"powershell.exe",
							["-NoProfile", "-NonInteractive", "-File", lockScript],
							{ windowsHide: true, stdio: "ignore" },
						);
			let setup;
			try {
				if (holder) await waitFor(locked, holder);
				setup = spawn(installer, ["/S", `/D=${directory}`], {
					cwd: directory,
					windowsHide: true,
					windowsVerbatimArguments: true,
					stdio: "ignore",
				});
				if (mode === "transient-lock") {
					await sleep(1200);
					expect(setup.exitCode).toBeNull();
					expect(existsSync(path.join(directory, "installed.txt"))).toBe(false);
					expect(await readFile(executable, "utf8")).toBe(
						"original executable",
					);
					await writeFile(release, "release");
				}
				const status = await exited(setup);
				if (mode === "persistent-lock") {
					expect(status).toBe(20);
					expect(existsSync(path.join(directory, "installed.txt"))).toBe(false);
					expect(await readFile(executable, "utf8")).toBe(
						"original executable",
					);
					expect(
						await readFile(path.join(directory, "rimecut-install.log"), "utf8"),
					).toContain("still unavailable for replacement");
				} else {
					expect(status).toBe(0);
					expect(await readFile(executable, "utf8")).toBe(
						"replacement executable",
					);
					expect(existsSync(path.join(directory, "installed.txt"))).toBe(true);
				}
				expect(existsSync(path.join(directory, "process-checked.txt"))).toBe(
					true,
				);
			} finally {
				await writeFile(release, "release");
				holder?.kill();
				setup?.kill();
				await Promise.all(
					[holder, setup].filter(Boolean).map((child) => exited(child)),
				);
			}
		},
		25000,
	);
}
