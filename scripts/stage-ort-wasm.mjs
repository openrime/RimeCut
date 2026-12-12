#!/usr/bin/env node
/**
 * Stages the onnxruntime-web wasm loader variants that ORT selects between at
 * runtime (plain / asyncify / jsep / jspi). The staged set must match the
 * installed onnxruntime-web version: ORT resolves these filenames itself, so
 * a partial set turns into 404s that kill every execution provider
 * ("no available backend found").
 *
 * Mirrors scripts/prepare-model.mjs: derived runtime assets are staged from
 * node_modules into apps/web/public/ort/ and never committed.
 */
import { copyFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { exit } from "node:process";

const CANDIDATE_ORT_DIRS = [
	resolve("node_modules/onnxruntime-web/dist"),
	resolve("apps/web/node_modules/onnxruntime-web/dist"),
	resolve(
		"packages/provider-tracking-yolov8n/node_modules/onnxruntime-web/dist",
	),
];
const ORT_DIST =
	CANDIDATE_ORT_DIRS.find((dir) => statSync(dir, { throwIfNoEntry: false })) ??
	CANDIDATE_ORT_DIRS[0];
const OUTPUT_DIRS = [
	resolve("apps/web/public/ort"),
	resolve("apps/tauri/public/ort"),
];

/** Every ort-wasm-simd-threaded* variant ORT 1.27.x can request at runtime. */
const REQUIRED = [
	"ort-wasm-simd-threaded.mjs",
	"ort-wasm-simd-threaded.wasm",
	"ort-wasm-simd-threaded.asyncify.mjs",
	"ort-wasm-simd-threaded.asyncify.wasm",
	"ort-wasm-simd-threaded.jsep.mjs",
	"ort-wasm-simd-threaded.jsep.wasm",
	"ort-wasm-simd-threaded.jspi.mjs",
	"ort-wasm-simd-threaded.jspi.wasm",
];

if (!statSync(ORT_DIST, { throwIfNoEntry: false })) {
	console.error(
		`stage-ort-wasm: onnxruntime-web is not installed (missing ${ORT_DIST}); run bun install`,
	);
	exit(1);
}

const distEntries = new Set(readdirSync(ORT_DIST));
for (const name of REQUIRED) {
	if (!distEntries.has(name)) {
		console.error(
			`stage-ort-wasm: onnxruntime-web dist is missing "${name}"; installed version does not provide the expected runtime variants`,
		);
		exit(1);
	}
}

for (const outputDir of OUTPUT_DIRS) {
	mkdirSync(outputDir, { recursive: true });
	for (const name of REQUIRED) {
		copyFileSync(resolve(ORT_DIST, name), resolve(outputDir, name));
	}
}
console.log(
	`staged ${REQUIRED.length} onnxruntime-web wasm variants for Web and Tauri`,
);
