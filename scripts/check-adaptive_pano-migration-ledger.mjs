import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const ledgerPath = path.join(
	repositoryRoot,
	"premium",
	"docs",
	"adaptive_pano-v3-migration-ledger.tsv",
);

const EXPECTED_PATH_COUNT = 141;
const EXPECTED_TEST_COUNT = 25;
const EXPECTED_PATH_SET_SHA256 =
	"a9604af4e9e6dfc680913e6a3d6fdeffa0263864f930a0c18617e5343514250b";
const EXPECTED_DOMAIN_COUNTS = new Map([
	["plugin-api", 2],
	["panorama-controlpts-ts", 22],
	["controlpts-rust-dll", 39],
	["web-renderer", 14],
	["preview-media-storage", 15],
	["tauri-host", 17],
	["core-rust-wasm", 13],
	["docs-gate-build", 19],
]);
const ALLOWED_DISPOSITIONS = new Set([
	"migrated",
	"v3-rewrite",
	"master-equivalent",
	"retired",
]);
const ALLOWED_STATUSES = new Set(["verified", "pending-stage3", "retired"]);
const HEADER = [
	"source_path",
	"domain",
	"disposition",
	"target_paths",
	"test_evidence",
	"status",
].join("\t");

function fail(message) {
	throw new Error(`[adaptive_pano-ledger] ${message}`);
}

function parseLedger() {
	const lines = readFileSync(ledgerPath, "utf8")
		.replaceAll("\r\n", "\n")
		.trimEnd()
		.split("\n");
	if (lines.shift() !== HEADER) fail("unexpected TSV header");
	return lines.map((line, index) => {
		const fields = line.split("\t");
		if (fields.length !== 6) {
			fail(`line ${index + 2} has ${fields.length} fields; expected 6`);
		}
		const [sourcePath, domain, disposition, targetPaths, testEvidence, status] =
			fields;
		return {
			sourcePath,
			domain,
			disposition,
			targetPaths: targetPaths ? targetPaths.split(";") : [],
			testEvidence: testEvidence ? testEvidence.split(";") : [],
			status,
		};
	});
}

function assertRelativePath(value, label) {
	if (
		path.isAbsolute(value) ||
		value.startsWith("../") ||
		value.includes("\\")
	) {
		fail(`${label} must be a repository-relative POSIX path: ${value}`);
	}
}

const entries = parseLedger();
if (entries.length !== EXPECTED_PATH_COUNT) {
	fail(`expected ${EXPECTED_PATH_COUNT} entries, found ${entries.length}`);
}

const sourcePaths = entries.map((entry) => entry.sourcePath);
const uniqueSourcePaths = new Set(sourcePaths);
if (uniqueSourcePaths.size !== entries.length)
	fail("source paths are not unique");
const sortedSourcePaths = [...sourcePaths].sort();
if (
	sourcePaths.some(
		(sourcePath, index) => sourcePath !== sortedSourcePaths[index],
	)
) {
	fail("source paths must be sorted");
}
const pathSetSha = createHash("sha256")
	.update(`${sortedSourcePaths.join("\n")}\n`)
	.digest("hex");
if (pathSetSha !== EXPECTED_PATH_SET_SHA256) {
	fail(`source path-set SHA mismatch: ${pathSetSha}`);
}

const domainCounts = new Map();
let testCount = 0;
let pendingCount = 0;
for (const entry of entries) {
	assertRelativePath(entry.sourcePath, "source_path");
	if (!EXPECTED_DOMAIN_COUNTS.has(entry.domain)) {
		fail(`unknown domain for ${entry.sourcePath}: ${entry.domain}`);
	}
	if (!ALLOWED_DISPOSITIONS.has(entry.disposition)) {
		fail(`unknown disposition for ${entry.sourcePath}: ${entry.disposition}`);
	}
	if (!ALLOWED_STATUSES.has(entry.status)) {
		fail(`unknown status for ${entry.sourcePath}: ${entry.status}`);
	}
	if (entry.disposition === "retired" && entry.status !== "retired") {
		fail(`retired path must use retired status: ${entry.sourcePath}`);
	}
	if (entry.disposition !== "retired" && entry.targetPaths.length === 0) {
		fail(`non-retired path has no target: ${entry.sourcePath}`);
	}
	if (entry.status === "pending-stage3") pendingCount += 1;
	domainCounts.set(entry.domain, (domainCounts.get(entry.domain) ?? 0) + 1);

	for (const targetPath of entry.targetPaths) {
		assertRelativePath(targetPath, "target_paths");
		if (targetPath.startsWith("premium/rust/crates/")) {
			fail(`target restores the obsolete premium crate layout: ${targetPath}`);
		}
		if (
			entry.status === "verified" &&
			!existsSync(path.join(repositoryRoot, targetPath))
		) {
			fail(`verified target does not exist: ${targetPath}`);
		}
	}

	const isTest =
		/(^|\/)(tests?|__tests__)(\/|$)/.test(entry.sourcePath) ||
		/\.(test|spec)\./.test(entry.sourcePath);
	if (isTest) {
		testCount += 1;
		if (entry.testEvidence.length === 0) {
			fail(`test path has no evidence: ${entry.sourcePath}`);
		}
	}
	for (const evidencePath of entry.testEvidence) {
		assertRelativePath(evidencePath, "test_evidence");
		if (
			entry.status === "verified" &&
			!existsSync(path.join(repositoryRoot, evidencePath))
		) {
			fail(`verified test evidence does not exist: ${evidencePath}`);
		}
	}
}

for (const [domain, expectedCount] of EXPECTED_DOMAIN_COUNTS) {
	const actualCount = domainCounts.get(domain) ?? 0;
	if (actualCount !== expectedCount) {
		fail(`${domain} expected ${expectedCount} entries, found ${actualCount}`);
	}
}
if (testCount !== EXPECTED_TEST_COUNT) {
	fail(`expected ${EXPECTED_TEST_COUNT} test paths, found ${testCount}`);
}

console.log(
	`[adaptive_pano-ledger] PASS: ${entries.length} paths, ${testCount} tests, ${pendingCount} pending stage 3 implementation targets`,
);
