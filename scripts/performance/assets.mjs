#!/usr/bin/env node

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
	createReadStream,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const configUrl = new URL("./config.json", import.meta.url);
const sha256Pattern = /^[a-f0-9]{64}$/;

export function loadConfig(path = configUrl) {
	const config = JSON.parse(readFileSync(path, "utf8"));
	if (config.version !== 1)
		throw new Error("unsupported performance asset config version");
	if (!config.package?.name || !config.package?.version)
		throw new Error("performance asset package identity is required");
	for (const [name, asset] of Object.entries(config.assets ?? {})) {
		if (
			typeof asset.path !== "string" ||
			asset.path.length === 0 ||
			asset.path.startsWith("/") ||
			asset.path.split("/").includes("..") ||
			!sha256Pattern.test(asset.sha256 ?? "")
		) {
			throw new Error(`invalid ${name} asset identity`);
		}
		if (!Number.isSafeInteger(asset.sizeBytes) || asset.sizeBytes <= 0) {
			throw new Error(`invalid ${name} asset size`);
		}
	}
	return config;
}

export function resolveAssetUrl(asset, { environment = process.env } = {}) {
	const base = environment.RIMECUT_PERFORMANCE_REGISTRY_URL;
	if (!base)
		throw new Error(
			"RIMECUT_PERFORMANCE_REGISTRY_URL must point to the configured asset package",
		);
	const baseUrl = new URL(base);
	if (
		baseUrl.protocol !== "https:" &&
		!(baseUrl.protocol === "http:" && environment.RIMECUT_PERFORMANCE_ALLOW_HTTP === "1")
	)
		throw new Error("performance asset registry must use HTTPS unless HTTP is explicitly enabled");
	if (
		!asset?.path ||
		asset.path.startsWith("/") ||
		asset.path.split("/").includes("..")
	)
		throw new Error("performance asset path must be relative to its package");
	if (!baseUrl.pathname.endsWith("/")) baseUrl.pathname += "/";
	return new URL(asset.path, baseUrl).href;
}

export function resolveAssetPath(
	name,
	{ args = {}, environment = process.env } = {},
) {
	const key = `RIMECUT_PERFORMANCE_${name.toUpperCase()}`;
	const path = args[name] ?? environment[key];
	if (!path)
		throw new Error(
			`${name} asset path is not configured; use --${name} or ${key}`,
		);
	return path;
}

export function hashFile(path) {
	return new Promise((resolveHash, reject) => {
		const hash = createHash("sha256");
		const stream = createReadStream(path);
		stream.on("error", reject);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("end", () => resolveHash(hash.digest("hex")));
	});
}

export function probeFile(
	path,
	{ ffprobe = "ffprobe", countFrames = false } = {},
) {
	return new Promise((resolveProbe, reject) => {
		const child = spawn(
			ffprobe,
			[
				"-v",
				"error",
				...(countFrames ? ["-count_frames"] : []),
				"-show_format",
				"-show_streams",
				"-of",
				"json",
				path,
			],
			{
				windowsHide: true,
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.once("error", reject);
		child.once("close", (code) => {
			if (code !== 0)
				return reject(
					new Error(
						`ffprobe failed for ${path}: ${stderr.trim() || `exit ${code}`}`,
					),
				);
			try {
				return resolveProbe(JSON.parse(stdout));
			} catch (error) {
				return reject(error);
			}
		});
	});
}

function verifyStreams(asset, streams) {
	const videos = streams.filter((stream) => stream.codec_type === "video");
	const audio = streams.filter((stream) => stream.codec_type === "audio");
	const expectedVideo = asset.streams?.video;
	const expectedAudio = asset.streams?.audio;
	if (videos.length !== expectedVideo?.count) {
		throw new Error(
			`${asset.id} video streams: expected ${expectedVideo?.count}, got ${videos.length}`,
		);
	}
	if (audio.length !== expectedAudio?.count) {
		throw new Error(
			`${asset.id} audio streams: expected ${expectedAudio?.count}, got ${audio.length}`,
		);
	}
	if (expectedVideo?.frameRate !== undefined) {
		const validRate = videos.every(
			(stream) =>
				stream.avg_frame_rate === expectedVideo.frameRate ||
				stream.r_frame_rate === expectedVideo.frameRate,
		);
		if (!validRate)
			throw new Error(
				`${asset.id} video streams have an unexpected frame rate`,
			);
	}
	if (
		["codec", "width", "height"].some(
			(key) => expectedVideo?.[key] !== undefined,
		)
	) {
		const valid = videos.every(
			(stream) =>
				(expectedVideo.codec === undefined ||
					stream.codec_name === expectedVideo.codec) &&
				(expectedVideo.width === undefined ||
					stream.width === expectedVideo.width) &&
				(expectedVideo.height === undefined ||
					stream.height === expectedVideo.height),
		);
		if (!valid)
			throw new Error(
				`${asset.id} video streams do not match the expected shape`,
			);
	}
}

export async function verifyAsset({
	asset,
	path,
	exists = existsSync,
	statFile = statSync,
	hashFile: getHash = hashFile,
	probeFile: getProbe = probeFile,
} = {}) {
	if (!asset || !path) throw new Error("asset and path are required");
	if (!exists(path)) throw new Error(`missing asset: ${path}`);
	const size = statFile(path).size;
	if (size !== asset.sizeBytes)
		throw new Error(
			`${asset.id} size mismatch: expected ${asset.sizeBytes}, got ${size}`,
		);
	const sha256 = await getHash(path);
	if (sha256 !== asset.sha256)
		throw new Error(
			`${asset.id} SHA-256 mismatch: expected ${asset.sha256}, got ${sha256}`,
		);
	const probe = await getProbe(path);
	verifyStreams(asset, probe.streams ?? []);
	return { id: asset.id, path: resolve(path), sizeBytes: size, sha256, probe };
}

export function outputPath(root, output) {
	const resolvedRoot = resolve(root);
	const candidate = resolve(resolvedRoot, output);
	const outside = relative(resolvedRoot, candidate);
	if (
		!output ||
		isAbsolute(output) ||
		outside === ".." ||
		outside.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
	) {
		throw new Error("output must be a relative path inside output root");
	}
	return candidate;
}

export function writeEvidence({ root, output, evidence } = {}) {
	const destination = outputPath(root, output);
	mkdirSync(dirname(destination), { recursive: true });
	const temporary = `${destination}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(evidence, null, 2)}\n`);
	renameSync(temporary, destination);
	return destination;
}

export async function downloadAsset({
	asset,
	destination,
	environment = process.env,
	fetchImpl = fetch,
} = {}) {
	const token = environment.RIMECUT_PERFORMANCE_ASSET_TOKEN;
	if (!token)
		throw new Error(
			"RIMECUT_PERFORMANCE_ASSET_TOKEN is required to download performance assets",
		);
	const url = resolveAssetUrl(asset, { environment });
	if (!url.startsWith("https://"))
		throw new Error("manual asset downloads require HTTPS");
	mkdirSync(dirname(destination), { recursive: true });
	const temporary = `${destination}.${process.pid}.download`;
	try {
		const response = await fetchImpl(url, {
			headers: { "PRIVATE-TOKEN": token },
			redirect: "error",
		});
		if (!response.ok)
			throw new Error(`asset download failed: HTTP ${response.status}`);
		writeFileSync(temporary, new Uint8Array(await response.arrayBuffer()));
		await verifyAsset({ asset, path: temporary });
		renameSync(temporary, destination);
		return destination;
	} finally {
		if (existsSync(temporary)) unlinkSync(temporary);
	}
}

function parseArgs(values) {
	const args = {};
	for (let index = 0; index < values.length; index += 1) {
		const value = values[index];
		if (!value.startsWith("--"))
			throw new Error(`unexpected argument: ${value}`);
		args[value.slice(2)] = values[index + 1];
		index += 1;
	}
	return args;
}

async function main() {
	const [command, ...values] = process.argv.slice(2);
	const args = parseArgs(values);
	const config = loadConfig();
	if (command === "verify") {
		const verified = [];
		for (const name of Object.keys(config.assets)) {
			verified.push(
				await verifyAsset({
					asset: config.assets[name],
					path: resolveAssetPath(name, { args }),
				}),
			);
		}
		const output = writeEvidence({
			root: args["output-dir"] ?? "performance-evidence",
			output: "asset-manifest.json",
			evidence: { version: config.version, assets: verified },
		});
		console.log(
			`verified ${verified.length} performance assets; manifest: ${output}`,
		);
		return;
	}
	if (command === "download") {
		const name = args.asset;
		if (!config.assets[name] || !args.destination)
			throw new Error(
				"download requires --asset <normal|panorama> and --destination <path>",
			);
		await downloadAsset({
			asset: config.assets[name],
			destination: args.destination,
		});
		console.log(`downloaded and verified ${name} asset`);
		return;
	}
	throw new Error(
		"usage: assets.mjs verify [--normal <path>] [--panorama <path>] [--output-dir <dir>] | download --asset <normal|panorama> --destination <path>",
	);
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	main().catch((error) => {
		console.error(
			`performance assets: ${error instanceof Error ? error.message : error}`,
		);
		process.exitCode = 1;
	});
}
