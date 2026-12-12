#!/usr/bin/env node

import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { argv } from "node:process";
import { fileURLToPath } from "node:url";

const OUTPUT_FILES = [
	"sbom.spdx.json",
	"license-inventory.json",
	"model-inventory.json",
	"patent-review.json",
];

const EXCLUDED_SOURCE_DIRECTORIES = new Set([
	".git",
	".next",
	".wave-1-1-a",
	"ci-delivery",
	"ci-results",
	"dist",
	"e2e-results",
	"gen",
	"node_modules",
	"pkg",
	"target",
]);
const DEFAULT_LICENSE_POLICY_PATH = fileURLToPath(
	new URL("./license-policy.json", import.meta.url),
);

function fail(message) {
	throw new Error(`release evidence: ${message}`);
}

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		fail(
			`invalid JSON in ${path}: ${error instanceof Error ? error.message : error}`,
		);
	}
}

function listFiles(root, predicate, directory = root) {
	const files = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			if (!EXCLUDED_SOURCE_DIRECTORIES.has(entry.name)) {
				files.push(...listFiles(root, predicate, path));
			}
		} else if (entry.isFile() && predicate(path)) {
			files.push(path);
		}
	}
	return files.sort((left, right) =>
		relative(root, left).localeCompare(relative(root, right)),
	);
}

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}
function sourceDigest(root, files) {
	return sha256(
		files
			.map(
				(path) =>
					`${relative(root, path).replaceAll("\\", "/")}\n${readFileSync(path)}`,
			)
			.join("\n"),
	);
}

function provenance({ commit, pipelineId, generatedAt, sourceDigest: digest }) {
	if (!/^[0-9a-f]{40}$/i.test(commit)) fail(`invalid commit: ${commit}`);
	if (!/^\d+$/.test(String(pipelineId)))
		fail(`invalid pipeline id: ${pipelineId}`);
	return {
		schemaVersion: 1,
		commit,
		pipelineId: Number(pipelineId),
		generatedAt,
		sourceDigest: digest,
	};
}

function packageManifests(root) {
	const manifests = [join(root, "package.json")];
	for (const workspaceRoot of ["apps", "packages"]) {
		const directory = join(root, workspaceRoot);
		if (!existsSync(directory)) continue;
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const manifest = join(directory, entry.name, "package.json");
			if (existsSync(manifest)) manifests.push(manifest);
		}
	}
	return manifests.sort().map((path) => ({ path, manifest: readJson(path) }));
}
function cargoManifests(root) {
	return listFiles(root, (path) => path.endsWith("Cargo.toml"))
		.map((path) => ({ path, contents: readFileSync(path, "utf8") }))
		.filter(({ contents }) => /^\[package\]\s*$/m.test(contents));
}

function cargoValue(contents, key) {
	return contents.match(
		new RegExp(`^${key}\\s*=\\s*["']([^"']+)["']`, "m"),
	)?.[1];
}

function buildLicenses(root, packages, crates) {
	const policyPath = join(root, "scripts", "license-policy.json");
	const configuredPolicyPath = existsSync(policyPath)
		? policyPath
		: DEFAULT_LICENSE_POLICY_PATH;
	const licensePolicy = existsSync(configuredPolicyPath)
		? readJson(configuredPolicyPath)
		: null;
	const thirdPartyPackages = new Set(licensePolicy?.thirdParty ?? []);
	const thirdPartyCargoSources = new Set(
		(licensePolicy?.thirdPartyCargoSources ?? []).map((source) =>
			source.replaceAll("\\", "/").replace(/\/$/, ""),
		),
	);
	const items = [
		...packages.map(({ path, manifest }) => {
			const id = manifest.name ?? relative(root, path);
			const thirdParty =
				manifest["rimecut-license-owner"] === "third-party" ||
				thirdPartyPackages.has(id);
			return {
				id,
				version: manifest.version ?? null,
				ecosystem: "npm",
				license:
					thirdParty || !licensePolicy?.projectLicense
						? (manifest.license ?? null)
						: licensePolicy.projectLicense,
				source: relative(root, path).replaceAll("\\", "/"),
			};
		}),
		...crates.map(({ path, contents }) => {
			const id = cargoValue(contents, "name") ?? relative(root, path);
			const source = relative(root, path).replaceAll("\\", "/");
			const thirdParty =
				licensePolicy?.thirdPartyCargo?.includes(id) === true ||
				[...thirdPartyCargoSources].some((directory) =>
					source.startsWith(`${directory}/`),
				);
			return {
				id,
				version: cargoValue(contents, "version") ?? null,
				ecosystem: "cargo",
				license:
					licensePolicy?.projectLicense && !thirdParty
						? licensePolicy.projectLicense
						: (cargoValue(contents, "license") ?? null),
				source,
			};
		}),
	];
	items.sort((left, right) =>
		`${left.ecosystem}:${left.id}`.localeCompare(
			`${right.ecosystem}:${right.id}`,
		),
	);
	return {
		items,
		unresolved: items
			.filter((item) => !item.license)
			.map((item) => ({ id: item.id, source: item.source })),
	};
}

function buildSbom(licenses, common) {
	const packages = licenses.items.map((item, index) => ({
		SPDXID: `SPDXRef-${index + 1}`,
		name: item.id,
		versionInfo: item.version ?? "NOASSERTION",
		downloadLocation: "NOASSERTION",
		licenseConcluded: item.license ?? "NOASSERTION",
		licenseDeclared: item.license ?? "NOASSERTION",
		filesAnalyzed: false,
	}));
	return {
		spdxVersion: "SPDX-2.3",
		dataLicense: "CC0-1.0",
		SPDXID: "SPDXRef-DOCUMENT",
		name: "RimeCut release SBOM",
		documentNamespace: `https://rimecut.dev/spdx/${common.commit}`,
		creationInfo: {
			created: common.generatedAt,
			creators: ["Tool: rimecut-release-evidence"],
		},
		packages,
		relationships: packages.map((item) => ({
			spdxElementId: "SPDXRef-DOCUMENT",
			relationshipType: "DESCRIBES",
			relatedSpdxElement: item.SPDXID,
		})),
		completenessStatus: "partial",
		unresolved: [
			"transitive Bun and Cargo dependency resolution is not included",
		],
		...common,
	};
}

function parseModelSource(modelSource) {
	const contents = readFileSync(modelSource, "utf8");
	const keyValues = Object.fromEntries(
		contents
			.split(/\r?\n/)
			.filter((line) => line.includes("="))
			.map((line) => line.split(/=(.*)/s, 2).map((value) => value.trim())),
	);
	const sourceCommit =
		keyValues["model-commit"] ??
		contents.match(/MODEL_COMMIT\s*=\s*["']([0-9a-f]{40})["']/i)?.[1] ??
		null;
	const hash =
		keyValues["model-sha256"] ??
		contents.match(
			/MODEL_SHA256\s*=\s*(?:\r?\n\s*)?["']([0-9a-f]{64})["']/i,
		)?.[1] ??
		null;
	const rawSize =
		keyValues["model-size"] ??
		contents.match(/MODEL_SIZE\s*=\s*([0-9_]+)/)?.[1] ??
		"0";
	return {
		sourceCommit,
		sha256: hash,
		sizeBytes: Number(String(rawSize).replaceAll("_", "")),
		sourceUrl:
			keyValues["model-url"] ??
			(sourceCommit
				? `https://raw.githubusercontent.com/caozisheng/rimeflow-yolov8n/${sourceCommit}/models/yolov8n.onnx`
				: null),
	};
}

function buildModel(modelSource, common) {
	if (!modelSource || !existsSync(modelSource)) {
		return { ...common, items: [], unresolved: ["model source is missing"] };
	}
	const values = parseModelSource(modelSource);
	const item = {
		id: "yolov8n.onnx",
		sourceUrl: values.sourceUrl,
		sourceCommit: values.sourceCommit,
		sha256: values.sha256,
		sizeBytes: values.sizeBytes,
		license: null,
		redistributionStatus: "review-required",
	};
	const unresolved = [
		...(item.sourceCommit ? [] : ["model source commit is missing"]),
		...(item.sha256 ? [] : ["model SHA-256 is missing"]),
		...(item.sizeBytes > 0 ? [] : ["model size is missing"]),
		"model license and redistribution approval are pending",
	];
	return { ...common, items: [item], unresolved };
}

function buildPatent(common) {
	return {
		...common,
		approvalStatus: "pending",
		reviewer: null,
		reviewedAt: null,
		items: [],
		unresolved: ["manual patent review evidence is required"],
	};
}

export function generateReleaseEvidence({
	rootDirectory,
	outputDirectory,
	commit,
	pipelineId,
	sourceDateEpoch = 0,
	modelSource,
}) {
	const root = resolve(rootDirectory);
	const output = resolve(outputDirectory);
	const packages = packageManifests(root);
	const crates = cargoManifests(root);
	const sourceFiles = [
		...packages.map((entry) => entry.path),
		...crates.map((entry) => entry.path),
		...(modelSource ? [resolve(modelSource)] : []),
	]
		.filter(existsSync)
		.sort();
	const common = provenance({
		commit,
		pipelineId,
		generatedAt: new Date(Number(sourceDateEpoch) * 1000).toISOString(),
		sourceDigest: sourceDigest(root, sourceFiles),
	});
	const licenses = buildLicenses(root, packages, crates);
	const documents = {
		"sbom.spdx.json": buildSbom(licenses, common),
		"license-inventory.json": { ...common, ...licenses },
		"model-inventory.json": buildModel(modelSource, common),
		"patent-review.json": buildPatent(common),
	};
	mkdirSync(output, { recursive: true });
	for (const name of OUTPUT_FILES) {
		writeFileSync(
			join(output, name),
			`${JSON.stringify(documents[name], null, 2)}\n`,
		);
	}
	return documents;
}

export function validateReleaseEvidenceDocuments(
	documents,
	{ commit, pipelineId },
) {
	for (const name of OUTPUT_FILES) {
		const document = documents[name];
		if (!document || typeof document !== "object" || Array.isArray(document)) {
			fail(`missing evidence document: ${name}`);
		}
		if (
			document.schemaVersion !== 1 ||
			document.commit !== commit ||
			String(document.pipelineId) !== String(pipelineId) ||
			Number.isNaN(Date.parse(document.generatedAt)) ||
			!/^[0-9a-f]{64}$/i.test(document.sourceDigest ?? "")
		) {
			fail(`invalid provenance: ${name}`);
		}
	}
	const sbom = documents["sbom.spdx.json"];
	if (
		sbom.spdxVersion !== "SPDX-2.3" ||
		!Array.isArray(sbom.packages) ||
		sbom.packages.length === 0 ||
		sbom.completenessStatus !== "complete" ||
		!Array.isArray(sbom.unresolved) ||
		sbom.unresolved.length > 0
	) {
		fail("invalid or incomplete SPDX SBOM");
	}
	const licenses = documents["license-inventory.json"];
	if (!Array.isArray(licenses.items) || !Array.isArray(licenses.unresolved)) {
		fail("invalid license inventory");
	}
	if (licenses.unresolved.length > 0) {
		fail("license inventory has unresolved items");
	}
	if (licenses.items.some((item) => !item.license)) {
		fail("license inventory has missing licenses");
	}
	if (
		licenses.items.some((item) =>
			String(item.license).startsWith("LicenseRef-"),
		)
	) {
		fail("license inventory has unapproved LicenseRef entries");
	}
	const models = documents["model-inventory.json"];
	if (!Array.isArray(models.items) || !Array.isArray(models.unresolved)) {
		fail("invalid model inventory");
	}
	if (models.unresolved.length > 0) {
		fail("model inventory has unresolved items");
	}
	if (
		models.items.some(
			(item) => !item.license || item.redistributionStatus !== "approved",
		)
	) {
		fail("model inventory is not approved for redistribution");
	}
	const patent = documents["patent-review.json"];
	if (
		patent.approvalStatus !== "approved" ||
		typeof patent.reviewer !== "string" ||
		patent.reviewer.length === 0 ||
		Number.isNaN(Date.parse(patent.reviewedAt)) ||
		!Array.isArray(patent.unresolved) ||
		patent.unresolved.length > 0
	) {
		fail("patent review is not approved");
	}
	return documents;
}

function option(name) {
	const index = argv.indexOf(name);
	const value = index < 0 ? undefined : argv[index + 1];
	if (!value || value.startsWith("--")) fail(`${name} requires a value`);
	return value;
}

if (argv[1] && resolve(argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		if (argv[2] !== "generate") {
			fail(
				"usage: generate-release-evidence.mjs generate --root DIR --output DIR --commit SHA --pipeline ID [--model-source FILE]",
			);
		}
		generateReleaseEvidence({
			rootDirectory: option("--root"),
			outputDirectory: option("--output"),
			commit: option("--commit"),
			pipelineId: option("--pipeline"),
			modelSource: argv.includes("--model-source")
				? option("--model-source")
				: undefined,
			sourceDateEpoch: process.env.SOURCE_DATE_EPOCH ?? 0,
		});
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exit(1);
	}
}
