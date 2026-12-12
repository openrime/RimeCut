#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { access, mkdir, rename, rm, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hashFile } from "./assets.mjs";
import { extractZipArchive } from "../browser-archive.mjs";

const execFileAsync = promisify(execFile);
export function validateBrowserVersion(version) {
	if (!/^\d+\.\d+\.\d+\.\d+$/.test(version))
		throw new Error(
			"RIMECUT_PERFORMANCE_BROWSER_VERSION must be a full pinned version",
		);
	return version;
}

export async function verifyBrowserArchive({ asset, path }) {
	const size = (await stat(path)).size;
	if (size !== asset.sizeBytes) throw new Error(`${asset.file}: size mismatch`);
	if ((await hashFile(path)) !== asset.sha256)
		throw new Error(`${asset.file}: SHA-256 mismatch`);
}

async function existingArchive(directory, names) {
	for (const name of names) {
		const path = join(directory, name);
		try {
			await access(path);
			return path;
		} catch {
			// Try the next explicitly supported local filename.
		}
	}
	throw new Error(
		`missing local browser archive; expected one of: ${names.join(", ")}`,
	);
}

async function runVersion(executable, label, version) {
	const command = label === "Chrome" ? "powershell.exe" : executable;
	const args =
		label === "Chrome"
			? [
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					`$ErrorActionPreference='Stop'; (Get-Item -LiteralPath '${executable.replaceAll("'", "''")}').VersionInfo.ProductVersion`,
				]
			: ["--version"];
	const result = await execFileAsync(command, args, {
		windowsHide: true,
		encoding: "utf8",
		timeout: 120_000,
	});
	const reported = `${result.stdout}${result.stderr}`.trim();
	if (reported.match(/\b\d+\.\d+\.\d+\.\d+\b/)?.[0] !== version)
		throw new Error(
			`${label} reported ${reported || "no version"}, expected ${version}`,
		);
	return reported;
}

export async function findReusableExecutable({
	destination,
	executable,
	label,
	version,
	inspectVersion = runVersion,
}) {
	const binary = resolve(destination, executable);
	try {
		await access(binary);
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
	try {
		const reported = await inspectVersion(binary, label, version);
		return reported.match(/\b\d+\.\d+\.\d+\.\d+\b/)?.[0] === version
			? { binary, reported }
			: null;
	} catch (error) {
		if (error instanceof Error && error.message.includes(`expected ${version}`))
			return null;
		throw error;
	}
}

async function extractArchive(
	archive,
	destination,
	archiveRoot,
	executable,
	label,
	version,
) {
	const reusable = await findReusableExecutable({
		destination,
		executable,
		label,
		version,
	});
	if (reusable) return reusable;

	const versionedDestination = `${destination}-${version}`;
	const versionedReusable = await findReusableExecutable({
		destination: versionedDestination,
		executable,
		label,
		version,
	});
	if (versionedReusable) return versionedReusable;

	let destinationExists = true;
	try {
		await access(versionedDestination);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		destinationExists = false;
	}
	const installedPath = destinationExists
		? `${versionedDestination}.${process.pid}.${randomUUID()}`
		: versionedDestination;
	const temporary = `${installedPath}.${process.pid}.${randomUUID()}.installing`;
	try {
		await mkdir(temporary, { recursive: true });
		try {
			extractZipArchive(archive, temporary);
		} catch (error) {
			throw new Error(`${label} archive extraction failed`, { cause: error });
		}
		const binary = resolve(temporary, archiveRoot, executable);
		const reported = await runVersion(binary, label, version);
		const extractedDirectory = resolve(temporary, archiveRoot);
		let publishedPath = installedPath;
		try {
			await rename(extractedDirectory, publishedPath);
		} catch (error) {
			if (
				installedPath !== versionedDestination ||
				(error.code !== "EEXIST" && error.code !== "ENOTEMPTY")
			)
				throw error;
			const raced = await findReusableExecutable({
				destination: versionedDestination,
				executable,
				label,
				version,
			});
			if (raced) return raced;
			publishedPath = `${versionedDestination}.${process.pid}.${randomUUID()}`;
			await rename(extractedDirectory, publishedPath);
		}
		return { binary: resolve(publishedPath, executable), reported };
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}

export async function prepareChrome({
	assetDirectory,
	version = process.env.RIMECUT_PERFORMANCE_BROWSER_VERSION || "152.0.7977.75",
} = {}) {
	if (process.platform !== "win32")
		throw new Error("local performance Chrome requires Windows Runner");
	if (!assetDirectory)
		throw new Error("performance asset directory is required");
	validateBrowserVersion(version);
	const directory = resolve(assetDirectory);
	const chromeArchive = await existingArchive(directory, ["chrome-win64.zip"]);
	const driverArchive = await existingArchive(directory, [
		"chromedriver-win64.zip",
	]);
	const chrome = await extractArchive(
		chromeArchive,
		join(directory, "chrome-win64"),
		"chrome-win64",
		"chrome.exe",
		"Chrome",
		version,
	);
	const chromedriver = await extractArchive(
		driverArchive,
		join(directory, "chromedriver-win64"),
		"chromedriver-win64",
		"chromedriver.exe",
		"ChromeDriver",
		version,
	);
	return {
		version,
		chromeBinary: chrome.binary,
		chromedriver: chromedriver.binary,
		chromeVersion: chrome.reported,
		chromedriverVersion: chromedriver.reported,
	};
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	console.log(
		JSON.stringify(
			await prepareChrome({
				assetDirectory: process.env.RIMECUT_PERFORMANCE_ASSET_DIR,
			}),
		),
	);
}
