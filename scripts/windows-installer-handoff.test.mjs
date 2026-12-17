import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdtemp,
	mkdir,
	readFile,
	rm,
	copyFile,
	access,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const windows = process.platform === "win32";
const helper = fileURLToPath(
	new URL(
		"../apps/tauri/src-tauri/src/desktop_updater/install.ps1",
		import.meta.url,
	),
);
let root;
let probe;
let application;
const encode = (script) => Buffer.from(script, "utf16le").toString("base64");
const literal = (value) => `'${value.replaceAll("'", "''")}'`;

beforeAll(async () => {
	if (!windows) return;
	root = await mkdtemp(path.join(tmpdir(), "rimecut-handoff-test-' "));
	probe = path.join(root, "probe.exe");
	application = path.join(root, "RimeCut.exe");
	const source =
		'using System; using System.IO; using System.Diagnostics; using System.Threading; public class InstallerProbe { public static void Main(string[] args) { if (args.Length > 0 && args[0] == "--hold") { Thread.Sleep(60000); return; } foreach (string id in Environment.GetEnvironmentVariable("RIMECUT_TEST_PROCESS_IDS").Split(\',\')) { try { using (Process process = Process.GetProcessById(int.Parse(id))) { if (!process.HasExited) Environment.Exit(90); } } catch (ArgumentException) {} } File.WriteAllText(Environment.GetEnvironmentVariable("RIMECUT_INSTALLER_PROBE"), string.Join("\\n", args)); } }';
	const result = spawnSync(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			encode(
				`$ErrorActionPreference='Stop'; Add-Type -TypeDefinition ${literal(source)} -OutputAssembly ${literal(probe)} -OutputType ConsoleApplication`,
			),
		],
		{ windowsHide: true, encoding: "utf8" },
	);
	expect(result.status, result.stderr).toBe(0);
	await copyFile(probe, application);
}, 15000);

afterAll(async () => {
	if (root) await rm(root, { recursive: true, force: true });
});

const exists = async (file) =>
	access(file).then(
		() => true,
		() => false,
	);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function exited(child, timeout = 12000) {
	const deadline = Date.now() + timeout;
	while (
		child.exitCode === null &&
		child.signalCode === null &&
		Date.now() < deadline
	)
		await sleep(50);
	if (child.exitCode === null && child.signalCode === null)
		throw new Error("Process did not exit before the test deadline");
	return child.exitCode;
}

for (const mode of [
	"normal",
	"parent-stuck",
	"sibling-stuck",
	"wrong-destination",
]) {
	for (const valid of mode === "normal" ? [true, false] : [true]) {
		test.skipIf(!windows)(
			`Windows helper ${mode}: ${mode === "wrong-destination" ? "rejects a different installation directory" : valid ? "runs verified setup only after all app processes exit" : "rejects changed bytes"}`,
			async () => {
				const staging = path.join(
					root,
					`${mode}-${valid ? "verified" : "corrupt"}`,
				);
				await mkdir(staging);
				const installer = path.join(staging, "setup.exe");
				await copyFile(probe, installer);
				const digest = valid
					? createHash("sha256")
							.update(await readFile(installer))
							.digest("hex")
					: "0".repeat(64);
				const marker = path.join(root, `${mode}-${valid}.launched`);
				const parent = spawn(application, ["--hold"], {
					windowsHide: true,
					stdio: "ignore",
				});
				const sibling =
					mode === "sibling-stuck" || mode === "parent-stuck"
						? spawn(application, ["--hold"], {
								windowsHide: true,
								stdio: "ignore",
							})
						: null;
				const otherDirectory = path.join(
					root,
					`${mode}-${valid}-other-install`,
				);
				await mkdir(otherDirectory);
				const otherApplication = path.join(otherDirectory, "RimeCut.exe");
				await copyFile(probe, otherApplication);
				const unrelated = spawn(otherApplication, ["--hold"], {
					windowsHide: true,
					stdio: "ignore",
				});
				const child = spawn(
					"powershell.exe",
					[
						"-NoProfile",
						"-NonInteractive",
						"-ExecutionPolicy",
						"Bypass",
						"-File",
						helper,
						"-Installer",
						installer,
						"-Staging",
						staging,
						"-ParentId",
						String(parent.pid),
						"-Digest",
						digest,
						"-Destination",
						mode === "wrong-destination" ? otherDirectory : root,
					],
					{
						windowsHide: true,
						stdio: "ignore",
						env: {
							...process.env,
							RIMECUT_INSTALLER_PROBE: marker,
							RIMECUT_TEST_PROCESS_IDS: [parent.pid, sibling?.pid]
								.filter(Boolean)
								.join(","),
						},
					},
				);
				try {
					if (mode === "wrong-destination") {
						expect(await exited(child)).toBe(1);
						expect(await exists(path.join(staging, "helper.ready"))).toBe(
							false,
						);
						expect(await exists(marker)).toBe(false);
						expect(parent.exitCode).toBeNull();
						expect(parent.signalCode).toBeNull();
						expect(
							await readFile(path.join(staging, "installer.log"), "utf8"),
						).toContain("does not match the installation directory");
						return;
					}
					const deadline = Date.now() + 10000;
					const ready = path.join(staging, "helper.ready");
					while (
						!(await exists(ready)) &&
						child.exitCode === null &&
						Date.now() < deadline
					)
						await sleep(50);
					expect(await readFile(ready, "utf8")).toBe(String(child.pid));
					expect(await exists(marker)).toBe(false);
					const startedWaiting = Date.now();
					if (mode !== "parent-stuck") {
						parent.kill();
						await exited(parent);
					}
					expect(await exited(child)).toBe(valid ? 0 : 1);
					if (mode !== "normal") {
						expect(Date.now() - startedWaiting).toBeGreaterThanOrEqual(4500);
						expect(Date.now() - startedWaiting).toBeLessThan(11000);
					}
					expect(unrelated.exitCode).toBeNull();
					expect(unrelated.signalCode).toBeNull();
					unrelated.kill();
					await exited(unrelated);
					if (valid) {
						const args = (await readFile(marker, "utf8")).split("\n");
						expect(args.slice(0, 3)).toEqual(["/P", "/UPDATE", "/R"]);
						expect(args.slice(3).join(" ")).toBe(`/D=${root}`);
						expect(await exists(staging)).toBe(false);
					} else {
						expect(await exists(marker)).toBe(false);
						expect(
							await readFile(path.join(staging, "installer.log"), "utf8"),
						).toContain("SHA-256 verification failed");
					}
				} finally {
					parent.kill();
					sibling?.kill();
					unrelated.kill();
					child.kill();
					await Promise.all(
						[parent, sibling, unrelated, child]
							.filter(Boolean)
							.map((process) => exited(process)),
					);
				}
			},
			20000,
		);
	}
}
