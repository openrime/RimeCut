#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import {
	compareAssetProbe,
	normalizeFfprobeJson,
	parseAssetManifest,
	resolveFixtureAssetPath,
} from "./asset-manifest";

const manifestPath =
	process.argv[2] ?? path.join(import.meta.dir, "fixtures", "asset-manifest.json");
const manifest = parseAssetManifest(readFileSync(manifestPath, "utf8"));
const fixtureRoot = process.env[manifest.fixtureRootEnv];
if (!fixtureRoot) {
	throw new Error(
		`Set ${manifest.fixtureRootEnv} to the directory containing the fixture assets`,
	);
}

let failed = false;
for (const asset of manifest.assets) {
	const assetPath = resolveFixtureAssetPath(fixtureRoot, asset.file);
	const stat = statSync(assetPath);
	const size = stat.size;
	const sha256 = await hashFile(assetPath);
	const probe = normalizeFfprobeJson(
		JSON.parse(
			execFileSync(
				"ffprobe",
				["-v", "error", "-show_format", "-show_streams", "-print_format", "json", assetPath],
				{ encoding: "utf8" },
			),
		),
	);
	const mismatches = [
		...(size === asset.sizeBytes
			? []
			: [`sizeBytes: expected ${asset.sizeBytes}, got ${size}`]),
		...(sha256 === asset.sha256
			? []
			: [`sha256: expected ${asset.sha256}, got ${sha256}`]),
		...compareAssetProbe(asset.expectedProbe, probe),
	];
	if (mismatches.length > 0) {
		failed = true;
		console.error(`FAIL ${asset.id} (${assetPath})`);
		for (const mismatch of mismatches) console.error(`  ${mismatch}`);
	} else {
		console.log(`OK ${asset.id} (${assetPath})`);
	}
}

if (failed) process.exitCode = 1;

async function hashFile(filePath: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(filePath)) {
		hash.update(chunk);
	}
	return hash.digest("hex");
}
