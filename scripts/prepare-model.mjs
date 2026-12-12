#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { exit } from "node:process";

const YOLO_SOURCE = resolve(
	"packages/rimeflow-yolov8n/rust/rimeflow-yolov8n/models/yolov8n.onnx",
);
const YOLO_SHA256 =
	"9e7e3921595672c4b97e78f78bf5604d86ffc117773da49f142d1047109d07ad";
const YOLO_SIZE = 12_851_098;
const YOLO_OUTPUT = resolve("apps/web/public/models/yolov8n.onnx");
const SAM_MODEL_DIR = resolve(
	"packages/rimeflow-mobile-sam/rust/rimeflow-mobile-sam/models",
);
const SAM_MANIFEST = resolve(SAM_MODEL_DIR, "manifest.json");
const SAM_OUTPUTS = [
	resolve("apps/web/public/models"),
	resolve("apps/tauri/public/models"),
];

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function valid(path, size, checksum) {
	return (
		existsSync(path) &&
		statSync(path).size === size &&
		sha256(path) === checksum
	);
}

function stage(source, output) {
	mkdirSync(dirname(output), { recursive: true });
	copyFileSync(source, output);
}

if (!valid(YOLO_SOURCE, YOLO_SIZE, YOLO_SHA256)) {
	console.error(
		`prepare-model: canonical YOLO model is missing or invalid: ${YOLO_SOURCE}`,
	);
	exit(1);
}
stage(YOLO_SOURCE, YOLO_OUTPUT);

if (!existsSync(SAM_MANIFEST)) {
	console.error(
		`prepare-model: MobileSAM manifest is missing: ${SAM_MANIFEST}`,
	);
	exit(1);
}

const samManifest = JSON.parse(readFileSync(SAM_MANIFEST, "utf8"));
const profile = samManifest?.profile;
const samAssets = profile ? [profile.encoder, profile.decoder] : [];
if (
	samManifest?.schemaVersion !== 1 ||
	samManifest?.modelId !== "mobile-sam" ||
	samAssets.length !== 2 ||
	samAssets.some(
		(asset) =>
			!asset?.file ||
			!Number.isSafeInteger(asset.size) ||
			typeof asset.sha256 !== "string",
	)
) {
	console.error(
		"prepare-model: MobileSAM manifest has an invalid asset contract",
	);
	exit(1);
}

for (const asset of samAssets) {
	const source = resolve(SAM_MODEL_DIR, asset.file);
	if (!valid(source, asset.size, asset.sha256)) {
		console.error(
			`prepare-model: canonical MobileSAM asset is missing or invalid: ${source}`,
		);
		exit(1);
	}
	for (const outputDir of SAM_OUTPUTS)
		stage(source, resolve(outputDir, asset.file));
}
for (const outputDir of SAM_OUTPUTS)
	stage(SAM_MANIFEST, resolve(outputDir, "mobile-sam-manifest.json"));

console.log(
	`prepared yolov8n.onnx and MobileSAM ${profile.id} from verified Public canonical assets`,
);
