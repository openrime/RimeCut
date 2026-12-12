import { execFileSync } from "node:child_process";

export function extractZipArchive(archive, destination) {
	const escapedArchive = archive.replaceAll("'", "''");
	const escapedDestination = destination.replaceAll("'", "''");
	const command = [
		"$ErrorActionPreference='Stop'",
		"Add-Type -AssemblyName System.IO.Compression.FileSystem",
		`[System.IO.Compression.ZipFile]::ExtractToDirectory('${escapedArchive}','${escapedDestination}')`,
	].join("; ");
	execFileSync(
		"powershell.exe",
		["-NoProfile", "-NonInteractive", "-Command", command],
		{ stdio: "pipe", timeout: 180000 },
	);
}
