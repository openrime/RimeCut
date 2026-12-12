import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	lstat,
	mkdir,
	readFile,
	readdir,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const defaultManifest = resolve(
	repoRoot,
	"tests/contracts/product-core.v1.json",
);
const schemaPath = resolve(
	repoRoot,
	"tests/contracts/product-evidence.v1.schema.json",
);
const fail = (message) => {
	throw new Error(`product evidence: ${message}`);
};

export function digest(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}
export function canonicalJson(value) {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}
function pointer(key) {
	return String(key).replaceAll("~", "~0").replaceAll("/", "~1");
}
function compare(expected, actual, path) {
	if (canonicalJson(expected) === canonicalJson(actual)) return;
	if (
		expected !== null &&
		actual !== null &&
		typeof expected === "object" &&
		typeof actual === "object" &&
		Array.isArray(expected) === Array.isArray(actual)
	) {
		for (const key of new Set([
			...Object.keys(expected),
			...Object.keys(actual),
		])) {
			compare(expected[key], actual[key], `${path}/${pointer(key)}`);
		}
	}
	fail(
		`${path}: expected ${canonicalJson(expected)}, actual ${canonicalJson(actual)}`,
	);
}
// Only the keywords used by the checked-in data-only schema are supported.
// Unknown validation keywords fail closed rather than silently weakening the gate.
function validate(value, rule, path, schema) {
	if (rule.$ref)
		return validate(
			value,
			schema.$defs[rule.$ref.split("/").at(-1)],
			path,
			schema,
		);
	for (const key of Object.keys(rule)) {
		if (
			![
				"type",
				"const",
				"required",
				"properties",
				"additionalProperties",
				"items",
				"minimum",
				"minLength",
				"pattern",
			].includes(key)
		)
			fail(`unsupported schema keyword ${key}`);
	}
	if ("const" in rule) compare(rule.const, value, path);
	if (rule.type) {
		const matches =
			rule.type === "object"
				? value !== null && typeof value === "object" && !Array.isArray(value)
				: rule.type === "array"
					? Array.isArray(value)
					: rule.type === "integer"
						? Number.isSafeInteger(value)
						: typeof value === rule.type;
		if (!matches) fail(`${path}: expected ${rule.type}`);
	}
	if (rule.minimum !== undefined && value < rule.minimum)
		fail(`${path}: below minimum`);
	if (rule.minLength !== undefined && value.length < rule.minLength)
		fail(`${path}: empty value`);
	if (rule.pattern && !new RegExp(rule.pattern).test(value))
		fail(`${path}: invalid format`);
	if (rule.type === "object") {
		for (const key of rule.required ?? [])
			if (!Object.hasOwn(value, key)) fail(`${path}/${key}: missing`);
		for (const [key, child] of Object.entries(value)) {
			if (rule.properties && Object.hasOwn(rule.properties, key))
				validate(
					child,
					rule.properties[key],
					`${path}/${pointer(key)}`,
					schema,
				);
			else if (rule.additionalProperties === false)
				fail(`${path}/${pointer(key)}: unexpected field`);
			else if (typeof rule.additionalProperties === "object")
				validate(
					child,
					rule.additionalProperties,
					`${path}/${pointer(key)}`,
					schema,
				);
		}
	}
	if (rule.items) {
		for (const [index, child] of value.entries()) {
			validate(child, rule.items, `${path}/${index}`, schema);
		}
	}
}
async function jsonFile(path) {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		fail(`JSON ${path}: ${error.message}`);
	}
}
async function containedFile(directory, artifact) {
	if (
		typeof artifact !== "string" ||
		artifact.length === 0 ||
		artifact.includes("\\") ||
		isAbsolute(artifact) ||
		artifact
			.split("/")
			.some((part) => part === ".." || part === "." || part === "") ||
		/^[A-Za-z]:/.test(artifact)
	)
		fail(`unsafe artifact path ${artifact}`);
	const base = await realpath(directory);
	const path = await realpath(resolve(base, artifact));
	const rel = relative(base, path);
	if (isAbsolute(rel) || rel.startsWith(".."))
		fail(`artifact escapes directory: ${artifact}`);
	return path;
}
async function regularDirectory(directory) {
	const info = await lstat(directory);
	if (info.isSymbolicLink() || !info.isDirectory())
		fail(`symbolic or invalid artifact directory: ${directory}`);
}
async function atomicWrite(path, bytes) {
	try {
		const info = await lstat(path);
		if (info.isSymbolicLink() || !info.isFile())
			fail(`symbolic or invalid artifact: ${path}`);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, bytes, { flag: "wx" });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}
async function auditBundle(directory, declared, prefix = "") {
	await regularDirectory(directory);
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const name = `${prefix}${entry.name}`;
		if (entry.isSymbolicLink()) fail(`symbolic artifact: ${name}`);
		if (entry.isDirectory()) {
			if (![...declared].some((file) => file.startsWith(`${name}/`)))
				fail(`unlisted artifact directory: ${name}`);
			await auditBundle(resolve(directory, entry.name), declared, `${name}/`);
		} else if (!entry.isFile() || !declared.has(name))
			fail(`unlisted artifact: ${name}`);
	}
}

async function loadRequirements(root, manifestPath) {
	if (process.env.RIMECUT_REGEN_PARITY !== undefined)
		fail(
			"RIMECUT_REGEN_PARITY must be unset; oracle regeneration is forbidden",
		);
	const bytes = await readFile(manifestPath);
	const manifest = JSON.parse(bytes.toString("utf8"));
	if (
		manifest.fixtureVersion !== 1 ||
		manifest.evidenceVersion !== 1 ||
		!Array.isArray(manifest.required) ||
		manifest.required.length === 0
	)
		fail("invalid requirement manifest");
	const keys = new Set();
	const cases = [];
	for (const requirement of manifest.required) {
		const key = `${requirement.surface}/${requirement.caseId}`;
		if (keys.has(key)) fail(`duplicate requirement ${key}`);
		keys.add(key);
		if (requirement.oracle !== "cli-serve-parity-v1")
			fail(`unknown oracle ${requirement.oracle}`);
		compare(
			[
				"request",
				"status",
				"revision-chain",
				"revision-hash",
				"final-document",
			],
			requirement.assertions,
			`${key}/assertions`,
		);
		const path = await containedFile(root, requirement.fixture);
		const fixtureBytes = await readFile(path);
		compare(
			requirement.fixtureDigest,
			digest(fixtureBytes),
			`${key}/fixtureDigest`,
		);
		const fixture = JSON.parse(fixtureBytes.toString("utf8"));
		if (
			!Array.isArray(requirement.stepIds) ||
			!Array.isArray(requirement.revisionCounters)
		)
			fail(`invalid required steps ${key}`);
		compare(
			requirement.stepIds,
			fixture.commands.map((command) => command.commandId),
			`${key}/stepIds`,
		);
		if (
			fixture.commands.length !== fixture.expected.revisionHashes.length ||
			requirement.revisionCounters.length !== fixture.commands.length
		)
			fail(`incomplete oracle ${key}`);
		cases.push({ requirement, fixture, key });
	}
	return { manifest, requirementsDigest: digest(bytes), cases };
}

/** Writes observations only. Expected values are never generated here. */
export async function writeProductEvidence({
	root = repoRoot,
	manifestPath = defaultManifest,
	directory,
	caseId,
	surface,
	provenance,
	protocolVersions,
	executor,
	providers,
	steps,
	finalDocument,
}) {
	const { manifest, requirementsDigest, cases } = await loadRequirements(
		root,
		manifestPath,
	);
	const match = cases.find((entry) => entry.key === `${surface}/${caseId}`);
	if (!match) fail(`unregistered case ${surface}/${caseId}`);
	compare(
		manifest.protocolVersions,
		protocolVersions,
		"producer/protocolVersions",
	);
	await mkdir(directory, { recursive: true });
	await regularDirectory(directory);
	await mkdir(resolve(directory, "snapshots"), { recursive: true });
	await regularDirectory(resolve(directory, "snapshots"));
	const outputs = {
		"steps.ndjson": `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
		"snapshots/final.json": `${JSON.stringify(finalDocument, null, 2)}\n`,
	};
	for (const [path, bytes] of Object.entries(outputs))
		await atomicWrite(resolve(directory, path), bytes);
	const run = {
		evidenceVersion: 1,
		caseId,
		surface,
		provenance,
		fixtureDigest: match.requirement.fixtureDigest,
		requirementsDigest,
		protocolVersions,
		executor,
		providers,
		runtime: { platform: process.platform, version: process.version },
		artifacts: Object.fromEntries(
			Object.entries(outputs).map(([path, bytes]) => [path, digest(bytes)]),
		),
		finalDocumentArtifact: "snapshots/final.json",
	};
	await atomicWrite(
		resolve(directory, "run.json"),
		`${JSON.stringify(run, null, 2)}\n`,
	);
}

/** Pinned cli-serve-parity-v1 oracle consistency; no execution attestation. */
export async function verifyProductEvidence({
	root = repoRoot,
	manifestPath = defaultManifest,
	directories,
	expectedCommit,
	expectedPipelineId,
}) {
	const { manifest, requirementsDigest, cases } = await loadRequirements(
		root,
		manifestPath,
	);
	const schema = await jsonFile(schemaPath);
	const seen = new Set();
	let stepCount = 0;
	let provenance;
	for (const directory of directories) {
		const run = await jsonFile(await containedFile(directory, "run.json"));
		validate(run, schema, "run", schema);
		const key = `${run.surface}/${run.caseId}`;
		if (seen.has(key)) fail(`duplicate run ${key}`);
		seen.add(key);
		const match = cases.find((entry) => entry.key === key);
		if (!match) fail(`unexpected run ${key}`);
		const { requirement, fixture } = match;
		compare(
			requirementsDigest,
			run.requirementsDigest,
			`${key}/requirementsDigest`,
		);
		compare(
			requirement.fixtureDigest,
			run.fixtureDigest,
			`${key}/fixtureDigest`,
		);
		compare(
			manifest.protocolVersions,
			run.protocolVersions,
			`${key}/protocolVersions`,
		);
		compare(requirement.executor, run.executor, `${key}/executor`);
		compare(requirement.providers, run.providers, `${key}/providers`);
		if (expectedCommit)
			compare(
				expectedCommit,
				run.provenance.commit,
				`${key}/provenance/commit`,
			);
		if (expectedPipelineId)
			compare(
				String(expectedPipelineId),
				run.provenance.pipelineId,
				`${key}/provenance/pipelineId`,
			);
		if (provenance) {
			compare(
				provenance.commit,
				run.provenance.commit,
				`${key}/provenance/commit`,
			);
			compare(
				provenance.pipelineId,
				run.provenance.pipelineId,
				`${key}/provenance/pipelineId`,
			);
		} else provenance = run.provenance;
		if (
			!Object.hasOwn(run.artifacts, "steps.ndjson") ||
			!Object.hasOwn(run.artifacts, run.finalDocumentArtifact)
		)
			fail(`${key}: missing required artifact`);
		await auditBundle(
			directory,
			new Set(["run.json", ...Object.keys(run.artifacts)]),
		);
		for (const [artifact, hash] of Object.entries(run.artifacts)) {
			const path = await containedFile(directory, artifact);
			compare(
				hash,
				digest(await readFile(path)),
				`${key}/artifacts/${artifact}/digest`,
			);
		}
		const ndjson = await readFile(
			await containedFile(directory, "steps.ndjson"),
			"utf8",
		);
		if (!ndjson.endsWith("\n")) fail(`${key}: truncated NDJSON`);
		let steps;
		try {
			steps = ndjson
				.slice(0, -1)
				.split("\n")
				.map((line) => JSON.parse(line));
		} catch (error) {
			fail(`${key}: invalid NDJSON: ${error.message}`);
		}
		compare(requirement.stepIds.length, steps.length, `${key}/steps/length`);
		let revision = fixture.document.revision;
		for (const [index, step] of steps.entries()) {
			const path = `${key}/${requirement.stepIds[index]}`;
			validate(step, schema.$defs.step, path, schema);
			compare(requirement.stepIds[index], step.stepId, `${path}/stepId`);
			compare(run.caseId, step.caseId, `${path}/caseId`);
			compare(run.surface, step.surface, `${path}/surface`);
			compare(fixture.commands[index], step.request, `${path}/request`);
			compare(revision, step.revisionBefore, `${path}/revisionBefore`);
			const next = {
				counter: requirement.revisionCounters[index],
				hash: fixture.expected.revisionHashes[index],
			};
			compare(next, step.revisionAfter, `${path}/revisionAfter`);
			compare("applied", step.response.status, `${path}/response/status`);
			compare(
				next,
				step.response.nextRevision,
				`${path}/response/nextRevision`,
			);
			compare(
				step.request.commandId,
				step.response.commandId,
				`${path}/response/commandId`,
			);
			compare(
				next,
				step.response.document.revision,
				`${path}/response/document/revision`,
			);
			revision = next;
		}
		const final = await jsonFile(
			await containedFile(directory, run.finalDocumentArtifact),
		);
		compare(
			JSON.parse(fixture.expected.finalDocumentCanonical),
			final,
			`${key}/document`,
		);
		stepCount += steps.length;
	}
	for (const { key } of cases)
		if (!seen.has(key)) fail(`missing required run ${key}`);
	return { runs: seen.size, steps: stepCount };
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	verifyProductEvidence({
		directories: process.argv.slice(2),
		expectedCommit:
			process.env.CI_COMMIT_SHA ??
			execFileSync("git", ["rev-parse", "HEAD"], {
				cwd: repoRoot,
				encoding: "utf8",
			}).trim(),
		expectedPipelineId: process.env.CI_PIPELINE_ID ?? "local",
	})
		.then((result) =>
			console.log(JSON.stringify({ status: "passed", ...result })),
		)
		.catch((error) => {
			console.error(error.message);
			process.exitCode = 1;
		});
}
