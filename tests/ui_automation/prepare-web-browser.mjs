!/usr/bin/env node
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, stat, rename, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { resolve } from "node:path";
import { extractZipArchive } from "../../scripts/browser-archive.mjs";

// Browser tools are shared data, not Issue26's performance fixtures or runner.
const version = "152.0.7977.75";
const assets = [
	{
		file: "chrome-win64.zip",
		bytes: 202789024,
		sha256: "2a749ac992885a9e309254ec4d9045df57a6fa9ed0fb7d30d07efd4d93056860",
		directory: "chrome-win64",
		executable: "chrome.exe",
	},
	{
		file: "chromedriver-win64.zip",
		bytes: 11207091,
		sha256: "dd286be513d700de9e57fa8e4db4b1b9fa0c774bb62cff7548d9e506d72a578b",
		directory: "chromedriver-win64",
		executable: "chromedriver.exe",
	},
];
if (process.platform !== "win32")
	throw new Error("this pinned browser preparation requires Windows");
const cache = resolve(
	process.env.RIMECUT_WEB_BROWSER_CACHE ??
		resolve(process.env.LOCALAPPDATA, "rimecut-web-e2e-browser", version),
);
await mkdir(cache, { recursive: true });
async function valid(path, asset) {
	try {
		return (
			(await stat(path)).size === asset.bytes &&
			createHash("sha256")
				.update(await readFile(path))
				.digest("hex") === asset.sha256
		);
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}
for (const asset of assets) {
	const archive = resolve(cache, asset.file);
	if (!(await valid(archive, asset))) {
		if (!process.env.CI_JOB_TOKEN)
			throw new Error(
				`missing verified ${archive}; CI_JOB_TOKEN needed for registry download`,
			);
		const base = process.env.CI_API_V4_URL;
		const project = process.env.CI_PROJECT_ID;
		if (!base || !project) {
			throw new Error("CI_API_V4_URL and CI_PROJECT_ID must configure the performance asset registry");
		}
		const url = `${base}/projects/${project}/packages/generic/rimecut-performance-fixtures/issue-26-v1/${asset.file}`;
		const response = await fetch(url, {
			headers: { "JOB-TOKEN": process.env.CI_JOB_TOKEN },
			redirect: "error",
			signal: AbortSignal.timeout(600000),
		});
		if (!response.ok || !response.body)
			throw new Error(`browser archive HTTP ${response.status}`);
		const temporary = `${archive}.${process.pid}.download`;
		try {
			await pipeline(
				Readable.fromWeb(response.body),
				createWriteStream(temporary, { flags: "wx" }),
			);
			if (!(await valid(temporary, asset)))
				throw new Error(`${asset.file}: pinned size/digest mismatch`);
			await rename(temporary, archive);
		} finally {
			await rm(temporary, { force: true });
		}
	}
	const temporary = resolve(cache, `${asset.directory}.${process.pid}.unpack`);
	try {
		extractZipArchive(archive, temporary);
		await rm(resolve(cache, asset.directory), { recursive: true, force: true });
		await rename(
			resolve(temporary, asset.directory),
			resolve(cache, asset.directory),
		);
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}
console.log(
	JSON.stringify({
		version,
		chrome: resolve(cache, "chrome-win64/chrome.exe"),
		driver: resolve(cache, "chromedriver-win64/chromedriver.exe"),
	}),
);
