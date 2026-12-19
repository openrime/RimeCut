import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const hookPath = path.join(
	repositoryRoot,
	"apps/tauri/src-tauri/windows/installer-hooks.nsh",
);
const helperPath = path.join(
	repositoryRoot,
	"apps/tauri/src-tauri/src/desktop_updater/install.ps1",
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
let oldSetup;
let oldExecutable;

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
	oldSetup = path.join(root, "old-setup.exe");
	oldExecutable = path.join(root, "old.exe");
	const oldProgram =
		"public class OldApplication { public static void Main() { System.Threading.Thread.Sleep(60000); } }";
	const compiled = spawnSync(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			Buffer.from(
				`$ErrorActionPreference='Stop'; Add-Type -TypeDefinition ${literal(oldProgram)} -OutputAssembly ${literal(oldExecutable)} -OutputType ConsoleApplication`,
				"utf16le",
			).toString("base64"),
		],
		{ windowsHide: true, encoding: "utf8" },
	);
	expect(compiled.status, compiled.stdout + compiled.stderr).toBe(0);
	const oldSource = path.join(root, "old.nsi");
	await writeFile(
		oldSource,
		`Unicode true
Name "RimeCut old-version regression"
OutFile "${nsisPath(oldSetup)}"
RequestExecutionLevel user
Section
    SetOutPath $INSTDIR
    File /oname=RimeCut.exe "${nsisPath(oldExecutable)}"
    WriteUninstaller "$INSTDIR\\uninstall.exe"
SectionEnd
Section Uninstall
    Delete "$INSTDIR\\RimeCut.exe"
    FileOpen $0 "$INSTDIR\\uninstalled.txt" w
    FileClose $0
SectionEnd
`,
	);
	const oldBuild = spawnSync(compiler, ["/V2", oldSource], {
		windowsHide: true,
		encoding: "utf8",
		timeout: 20000,
	});
	expect(oldBuild.status, oldBuild.stdout + oldBuild.stderr).toBe(0);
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
!include "MUI2.nsh"
!macro CheckIfAppIsRunning executableName productName
    FileOpen $0 "$INSTDIR\\process-checked.txt" w
    FileClose $0
!macroend
${include}
; Match Tauri: installerHooks is included BEFORE these defines exist.
!define MAINBINARYNAME "RimeCut"
!define PRODUCTNAME "RimeCut"
Name "RimeCut replacement regression"
OutFile "${nsisPath(installer)}"
RequestExecutionLevel user
SilentInstall silent
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
Section
    IfFileExists "$INSTDIR\\uninstall.exe" 0 old_uninstall_done
    ExecWait '$\\"$INSTDIR\\uninstall.exe$\\" /S _?=$INSTDIR' $0
    IntCmp $0 0 old_uninstall_done
        SetErrorLevel 22
        Quit
    old_uninstall_done:
    SetOutPath $INSTDIR
    !ifmacrodef NSIS_HOOK_PREINSTALL
        !insertmacro NSIS_HOOK_PREINSTALL
    !endif
    ClearErrors
    SetOverwrite on
    ReadEnvStr $0 RIMECUT_TEST_COPY_FAILURE
    StrCmp $0 "1" copy_failed
    File /oname=RimeCut.exe "${nsisPath(payload)}"
    IfErrors copy_failed copy_succeeded
    copy_failed:
        SetErrorLevel 21
        Abort
    copy_succeeded:
    ReadEnvStr $0 RIMECUT_TEST_COPY_FAILURE
    StrCmp $0 "2" copy_failed
    !ifmacrodef NSIS_HOOK_POSTINSTALL
        !insertmacro NSIS_HOOK_POSTINSTALL
    !endif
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
	expect(result.stdout + result.stderr).not.toMatch(
		/unknown (?:variable|constant)/i,
	);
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

for (const mode of [
	"transient-lock",
	"shared-writer",
	"mapped-reader",
	"uninstall-reinstall",
	"helper-uninstall-reinstall",
	"copy-failure",
	"post-copy-failure",
	"persistent-lock",
	"fresh-install",
]) {
	test.skipIf(!canRun)(
		`NSIS ${mode}: automatic replacement waits for writability or fails before copying`,
		async () => {
			const directory = path.join(root, mode);
			await mkdir(directory);
			const executable = path.join(directory, "RimeCut.exe");
			const locked = path.join(directory, "locked.txt");
			const release = path.join(directory, "release.txt");
			const lockScript = path.join(directory, "hold.ps1");
			const uninstallFirst = mode.includes("uninstall-reinstall");
			if (uninstallFirst) {
				const installed = spawnSync(oldSetup, ["/S", `/D=${directory}`], {
					windowsHide: true,
					windowsVerbatimArguments: true,
					cwd: directory,
					timeout: 10000,
				});
				expect(installed.status).toBe(0);
				expect(await readFile(executable)).toEqual(
					await readFile(oldExecutable),
				);
			} else if (mode !== "fresh-install")
				await writeFile(executable, "original executable");
			await writeFile(
				lockScript,
				`$ErrorActionPreference='Stop'
$file=[IO.File]::Open(${literal(executable)},[IO.FileMode]::Open,[IO.FileAccess]::${mode === "shared-writer" ? "ReadWrite" : "Read"},[IO.FileShare]::${["shared-writer", "mapped-reader", "uninstall-reinstall", "helper-uninstall-reinstall"].includes(mode) ? "ReadWrite -bor [IO.FileShare]::Delete" : "Read"})
try {
    ${["mapped-reader", "helper-uninstall-reinstall"].includes(mode) ? "$mapping=[IO.MemoryMappedFiles.MemoryMappedFile]::CreateFromFile($file, [guid]::NewGuid().ToString(), 0, [IO.MemoryMappedFiles.MemoryMappedFileAccess]::Read, [IO.HandleInheritability]::None, $true); $view=$mapping.CreateViewAccessor(0, 0, [IO.MemoryMappedFiles.MemoryMappedFileAccess]::Read)" : ""}
    [IO.File]::WriteAllText(${literal(locked)}, 'ready')
    while (-not (Test-Path -LiteralPath ${literal(release)})) { Start-Sleep -Milliseconds 50 }
} finally { if ($view) { $view.Dispose() }; if ($mapping) { $mapping.Dispose() }; $file.Dispose() }
`,
			);
			const holder =
				mode === "fresh-install" || mode.includes("copy-failure")
					? null
					: spawn(
							"powershell.exe",
							["-NoProfile", "-NonInteractive", "-File", lockScript],
							{ windowsHide: true, stdio: "ignore" },
						);
			let setup;
			let parent;
			try {
				if (holder) await waitFor(locked, holder);
				const setupEnvironment = {
					...process.env,
					RIMECUT_TEST_COPY_FAILURE:
						mode === "copy-failure"
							? "1"
							: mode === "post-copy-failure"
								? "2"
								: "0",
				};
				if (mode === "helper-uninstall-reinstall") {
					const staging = path.join(root, "handoff-staging");
					await mkdir(staging);
					const stagedInstaller = path.join(staging, "setup.exe");
					await copyFile(installer, stagedInstaller);
					const digest = createHash("sha256")
						.update(await readFile(stagedInstaller))
						.digest("hex");
					parent = spawn(executable, [], {
						cwd: directory,
						windowsHide: true,
						stdio: "ignore",
					});
					setup = spawn(
						"powershell.exe",
						[
							"-NoProfile",
							"-NonInteractive",
							"-ExecutionPolicy",
							"Bypass",
							"-File",
							helperPath,
							"-Installer",
							stagedInstaller,
							"-Staging",
							staging,
							"-ParentId",
							String(parent.pid),
							"-Digest",
							digest,
							"-Destination",
							directory,
						],
						{
							cwd: directory,
							windowsHide: true,
							stdio: "ignore",
							env: setupEnvironment,
						},
					);
					await waitFor(path.join(staging, "helper.ready"), setup);
					parent.kill();
					await exited(parent);
				} else {
					setup = spawn(installer, ["/S", `/D=${directory}`], {
						cwd: directory,
						windowsHide: true,
						windowsVerbatimArguments: true,
						stdio: "ignore",
						env: setupEnvironment,
					});
				}
				if (uninstallFirst)
					await waitFor(path.join(directory, "uninstalled.txt"), setup);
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
				if (mode.includes("copy-failure")) {
					expect(status).not.toBe(0);
					expect(await readFile(executable, "utf8")).toBe(
						"original executable",
					);
					expect(existsSync(path.join(directory, "installed.txt"))).toBe(false);
				} else if (mode === "persistent-lock") {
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
				if (
					["shared-writer", "mapped-reader"].includes(mode) ||
					uninstallFirst
				) {
					expect(holder.exitCode).toBeNull();
					expect(holder.signalCode).toBeNull();
				}
				expect(existsSync(path.join(directory, "process-checked.txt"))).toBe(
					true,
				);
			} finally {
				await writeFile(release, "release");
				holder?.kill();
				setup?.kill();
				parent?.kill();
				await Promise.all(
					[holder, setup, parent].filter(Boolean).map((child) => exited(child)),
				);
			}
		},
		30000,
	);
}
