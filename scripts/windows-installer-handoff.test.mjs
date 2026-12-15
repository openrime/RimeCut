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
const encode = (script) => Buffer.from(script, "utf16le").toString("base64");
const literal = (value) => `'${value.replaceAll("'", "''")}'`;

beforeAll(async () => {
	if (!windows) return;
	root = await mkdtemp(path.join(tmpdir(), "rimecut-handoff-test-' "));
	probe = path.join(root, "probe.exe");
	const source =
		'using System; using System.IO; public class InstallerProbe { public static void Main(string[] args) { File.WriteAllText(Environment.GetEnvironmentVariable("RIMECUT_INSTALLER_PROBE"), string.Join("\\n", args)); } }';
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
async function exited(child) {
	if (child.exitCode !== null) return child.exitCode;
	return new Promise((resolve, reject) => {
		child.once("exit", resolve);
		child.once("error", reject);
	});
}

for (const valid of [true, false]) {
	test.skipIf(!windows)(
		`Windows helper waits for parent exit and ${valid ? "runs verified setup" : "rejects changed bytes"}`,
		async () => {
			const staging = path.join(root, valid ? "verified" : "corrupt");
			await mkdir(staging);
			const installer = path.join(staging, "setup.exe");
			await copyFile(probe, installer);
			const digest = valid
				? createHash("sha256")
						.update(await readFile(installer))
						.digest("hex")
				: "0".repeat(64);
			const marker = path.join(root, `${valid}.launched`);
			const parent = spawn(
				"powershell.exe",
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					"Start-Sleep -Seconds 60",
				],
				{ windowsHide: true, stdio: "ignore" },
			);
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
					"C:\\Install path with spaces",
				],
				{
					windowsHide: true,
					stdio: "ignore",
					env: { ...process.env, RIMECUT_INSTALLER_PROBE: marker },
				},
			);
			try {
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
				parent.kill();
				expect(await exited(child)).toBe(valid ? 0 : 1);
				if (valid) {
					const args = (await readFile(marker, "utf8")).split("\n");
					expect(args.slice(0, 3)).toEqual(["/P", "/UPDATE", "/R"]);
					expect(args.slice(3).join(" ")).toBe(
						"/D=C:\\Install path with spaces",
					);
					expect(await exists(staging)).toBe(false);
				} else {
					expect(await exists(marker)).toBe(false);
					expect(
						await readFile(path.join(staging, "installer.log"), "utf8"),
					).toContain("SHA-256 verification failed");
				}
			} finally {
				parent.kill();
				child.kill();
			}
		},
		20000,
	);
}
