import path from "node:path";

export interface AssetProbeStream {
	readonly index: number;
	readonly codecType: string;
	readonly codecName?: string;
	readonly width?: number;
	readonly height?: number;
	readonly frameRate: string;
	readonly frameCount?: number;
}

export interface AssetProbeSnapshot {
	readonly formatName: string;
	readonly durationSeconds: number;
	readonly streams: readonly AssetProbeStream[];
}

export interface RegressionAsset {
	readonly id: string;
	readonly file: string;
	readonly sha256: string;
	readonly sizeBytes: number;
	readonly purposes: readonly string[];
	readonly expectedProbe: AssetProbeSnapshot;
}

export interface AssetManifest {
	readonly version: 1;
	readonly fixtureRootEnv: string;
	readonly assets: readonly RegressionAsset[];
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const DURATION_TOLERANCE_SECONDS = 0.001;

export function parseAssetManifest(raw: string): AssetManifest {
	const value: unknown = JSON.parse(raw);
	const root = requireRecord(value, "manifest");
	if (root.version !== 1) {
		throw new Error("asset manifest: version must be 1");
	}
	if (
		typeof root.fixtureRootEnv !== "string" ||
		!ENV_NAME_PATTERN.test(root.fixtureRootEnv)
	) {
		throw new Error("asset manifest: fixtureRootEnv must be an environment name");
	}
	if (!Array.isArray(root.assets) || root.assets.length === 0) {
		throw new Error("asset manifest: assets must be a non-empty array");
	}
	const ids = new Set<string>();
	const assets = root.assets.map((asset, index) => {
		const entry = parseAsset(asset, index);
		if (ids.has(entry.id)) {
			throw new Error(`asset manifest: duplicate asset id "${entry.id}"`);
		}
		ids.add(entry.id);
		return entry;
	});
	return {
		version: 1,
		fixtureRootEnv: root.fixtureRootEnv,
		assets,
	};
}

export function resolveFixtureAssetPath(
	fixtureRoot: string,
	fixtureRelativePath: string,
): string {
	validateFixtureRelativePath(fixtureRelativePath, "asset file");
	const root = path.resolve(fixtureRoot);
	const resolved = path.resolve(root, fixtureRelativePath);
	const relative = path.relative(root, resolved);
	if (relative.startsWith("..") || path.isAbsolute(relative)) {
		throw new Error("asset file must be a fixture-relative path");
	}
	return resolved.replaceAll("\\", "/");
}

export function normalizeFfprobeJson(value: unknown): AssetProbeSnapshot {
	const root = requireRecord(value, "ffprobe output");
	const format = requireRecord(root.format, "ffprobe format");
	if (!Array.isArray(root.streams)) {
		throw new Error("ffprobe output: streams must be an array");
	}
	return {
		formatName: requireString(format.format_name, "ffprobe format.format_name"),
		durationSeconds: parseFiniteNumber(
			format.duration,
			"ffprobe format.duration",
		),
		streams: root.streams.map((stream, index) => {
			const item = requireRecord(stream, `ffprobe streams[${index}]`);
			const width = optionalFiniteNumber(item.width);
			const height = optionalFiniteNumber(item.height);
			const codecName = optionalString(item.codec_name);
			const frameCount = optionalInteger(item.nb_frames);
			return {
				index: parseInteger(item.index, `ffprobe streams[${index}].index`),
				codecType: requireString(
					item.codec_type,
					`ffprobe streams[${index}].codec_type`,
				),
				...(codecName === undefined ? {} : { codecName }),
				...(width === undefined ? {} : { width }),
				...(height === undefined ? {} : { height }),
				frameRate: requireString(
					item.avg_frame_rate,
					`ffprobe streams[${index}].avg_frame_rate`,
				),
				...(frameCount === undefined ? {} : { frameCount }),
			};
		}),
	};
}

export function compareAssetProbe(
	expected: AssetProbeSnapshot,
	actual: AssetProbeSnapshot,
): string[] {
	const mismatches: string[] = [];
	compareField(mismatches, "formatName", expected.formatName, actual.formatName);
	if (
		Math.abs(expected.durationSeconds - actual.durationSeconds) >
		DURATION_TOLERANCE_SECONDS
	) {
		mismatches.push(
			`durationSeconds: expected ${expected.durationSeconds}, got ${actual.durationSeconds}`,
		);
	}
	compareField(
		mismatches,
		"streams.length",
		expected.streams.length,
		actual.streams.length,
	);
	for (let index = 0; index < expected.streams.length; index++) {
		const expectedStream = expected.streams[index];
		const actualStream = actual.streams[index];
		if (!expectedStream || !actualStream) continue;
		for (const field of [
			"index",
			"codecType",
			"codecName",
			"width",
			"height",
			"frameRate",
			"frameCount",
		] as const) {
			if (expectedStream[field] === undefined) continue;
			compareField(
				mismatches,
				`streams[${index}].${field}`,
				expectedStream[field],
				actualStream[field],
			);
		}
	}
	return mismatches;
}

function parseAsset(value: unknown, index: number): RegressionAsset {
	const prefix = `asset manifest: assets[${index}]`;
	const item = requireRecord(value, prefix);
	const id = requireString(item.id, `${prefix}.id`);
	const file = requireString(item.file, `${prefix}.file`);
	validateFixtureRelativePath(file, `${prefix}.file`);
	const sha256 = requireString(item.sha256, `${prefix}.sha256`);
	if (!SHA256_PATTERN.test(sha256)) {
		throw new Error(`${prefix}.sha256 must be 64 lowercase hex characters`);
	}
	const sizeBytes = parseInteger(item.sizeBytes, `${prefix}.sizeBytes`);
	if (sizeBytes <= 0) throw new Error(`${prefix}.sizeBytes must be positive`);
	if (
		!Array.isArray(item.purposes) ||
		item.purposes.length === 0 ||
		!item.purposes.every((purpose) =>
			typeof purpose === "string" && purpose.length > 0
		)
	) {
		throw new Error(`${prefix}.purposes must be a non-empty string array`);
	}
	return {
		id,
		file,
		sha256,
		sizeBytes,
		purposes: item.purposes,
		expectedProbe: parseProbeSnapshot(item.expectedProbe, `${prefix}.expectedProbe`),
	};
}

function parseProbeSnapshot(value: unknown, prefix: string): AssetProbeSnapshot {
	const item = requireRecord(value, prefix);
	if (!Array.isArray(item.streams) || item.streams.length === 0) {
		throw new Error(`${prefix}.streams must be a non-empty array`);
	}
	return {
		formatName: requireString(item.formatName, `${prefix}.formatName`),
		durationSeconds: parseFiniteNumber(
			item.durationSeconds,
			`${prefix}.durationSeconds`,
		),
		streams: item.streams.map((stream, index) => {
			const streamPrefix = `${prefix}.streams[${index}]`;
			const row = requireRecord(stream, streamPrefix);
			const width = optionalFiniteNumber(row.width);
			const height = optionalFiniteNumber(row.height);
			const codecName = optionalString(row.codecName);
			const frameCount = optionalInteger(row.frameCount);
			return {
				index: parseInteger(row.index, `${streamPrefix}.index`),
				codecType: requireString(row.codecType, `${streamPrefix}.codecType`),
				...(codecName === undefined ? {} : { codecName }),
				...(width === undefined ? {} : { width }),
				...(height === undefined ? {} : { height }),
				frameRate: requireString(row.frameRate, `${streamPrefix}.frameRate`),
				...(frameCount === undefined ? {} : { frameCount }),
			};
		}),
	};
}

function validateFixtureRelativePath(value: string, prefix: string): void {
	if (
		value.includes("\\") ||
		path.posix.isAbsolute(value) ||
		/^[A-Za-z]:\//.test(value) ||
		value.split("/").includes("..")
	) {
		throw new Error(`${prefix} must be a fixture-relative path`);
	}
}

function requireRecord(
	value: unknown,
	prefix: string,
): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${prefix} must be an object`);
	}
	return value as Record<string, unknown>;
}

function requireString(value: unknown, prefix: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`${prefix} must be a non-empty string`);
	}
	return value;
}

function parseFiniteNumber(value: unknown, prefix: string): number {
	const number = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(number)) throw new Error(`${prefix} must be finite`);
	return number;
}

function optionalFiniteNumber(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	const number = typeof value === "number" ? value : Number(value);
	return Number.isFinite(number) ? number : undefined;
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalInteger(value: unknown): number | undefined {
	if (value === undefined || value === null) return undefined;
	const number = Number(value);
	return Number.isInteger(number) ? number : undefined;
}

function parseInteger(value: unknown, prefix: string): number {
	const number = parseFiniteNumber(value, prefix);
	if (!Number.isInteger(number)) throw new Error(`${prefix} must be an integer`);
	return number;
}

function compareField(
	mismatches: string[],
	pathName: string,
	expected: unknown,
	actual: unknown,
): void {
	if (Object.is(expected, actual)) return;
	mismatches.push(
		`${pathName}: expected ${String(expected)}, got ${String(actual)}`,
	);
}
