import { describe, expect, test } from "bun:test";
import {
	canonicalJsonStringify,
	parseProjectTransactionPayload,
	PROJECT_TRANSACTION_PAYLOAD_VERSION,
	type ProjectTransactionOperation,
	type ProjectTransactionPayload,
} from "../src/headless/host";

const timestamp = "2026-10-20T12:34:56.789Z";
const scene = {
	sceneId: "scene-a",
	ownerFeatureId: "rimecut.timeline",
	payloadSchemaVersion: 1,
	payloadHash: "existing-hash",
	futureRef: { retained: null },
	payload: {
		id: "scene-a",
		name: "Inserted",
		futureScene: [null, { retained: true }],
	},
};
const operations: readonly ProjectTransactionOperation[] = [
	{
		op: "scene.create",
		sceneId: "new",
		mainTrackId: "track",
		name: "",
		isMain: false,
		createdAt: timestamp,
		updatedAt: timestamp,
	},
	{ op: "scene.insert", scene },
	{
		op: "scene.replace-content",
		scene: { ...scene, payload: { ...scene.payload, name: "Updated" } },
	},
	{ op: "scene.rename", sceneId: "scene-a", name: "", updatedAt: timestamp },
	{ op: "scene.remove", sceneIds: ["scene-a", "scene-b"] },
	{ op: "scene.reorder", fromIndex: -2, toIndex: Number.MAX_SAFE_INTEGER },
	{
		op: "scene.repair",
		createMain: {
			sceneId: "main",
			mainTrackId: "main-track",
			createdAt: timestamp,
			updatedAt: timestamp,
		},
	},
	{ op: "scene.set-current", sceneId: "scene-a" },
	{
		op: "project.update-settings",
		updates: {
			frameRateNumerator: 30,
			frameRateDenominator: 1,
			width: 1920,
			height: 1080,
			background: { type: "color", color: "black" },
			canvasSizeMode: "custom",
			lastCustomCanvasSize: null,
			originalCanvasSize: { width: 640, height: 480, futureCanvas: null },
			extensions: { plugin: [1, null] },
		},
	},
	{ op: "project.update-metadata", updates: { title: "", updatedAtMs: 0 } },
];
function payload(
	ops: readonly unknown[] = operations,
): Record<string, unknown> {
	return { payloadVersion: 1, history: "record", operations: ops };
}
function rejectOperation(operation: unknown): void {
	expect(parseProjectTransactionPayload(payload([operation]))).toBeNull();
}

describe("project transaction payload v1 serde", () => {
	test("exports its independent payload version", () => {
		expect(PROJECT_TRANSACTION_PAYLOAD_VERSION).toBe(2);
	});
	for (const operation of operations) {
		test(`round-trips ${operation.op} without domain normalization`, () => {
			const wire = payload([operation]);
			const parsed = parseProjectTransactionPayload(wire);
			expect(parsed).not.toBeNull();
			expect(canonicalJsonStringify(parsed)).toBe(canonicalJsonStringify(wire));
			expect(structuredClone(parsed)).toEqual(wire);
		});
	}
	test("keeps the readonly typed payload structurally usable as opaque command data", () => {
		const typed: ProjectTransactionPayload = {
			payloadVersion: 1,
			history: "none",
			operations,
		};
		const opaque: Readonly<Record<string, unknown>> = typed;
		expect(parseProjectTransactionPayload(opaque)).toEqual(typed);
	});
	test("preserves complete wrapped persisted scene references and unknown fields", () => {
		const wrapped = {
			...scene,
			payload: {
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 1,
				payloadHash: "old-inner-hash",
				futureWrapper: { keep: true },
				scenePayload: scene.payload,
			},
		};
		const wire = payload([{ op: "scene.insert", scene: wrapped }]);
		expect(canonicalJsonStringify(parseProjectTransactionPayload(wire))).toBe(
			canonicalJsonStringify(wire),
		);
	});
	test("accepts repair without createMain and nullable canvas replacements", () => {
		expect(
			parseProjectTransactionPayload(payload([{ op: "scene.repair" }])),
		).not.toBeNull();
		expect(
			parseProjectTransactionPayload(
				payload([
					{
						op: "project.update-settings",
						updates: { lastCustomCanvasSize: null, originalCanvasSize: null },
					},
				]),
			),
		).not.toBeNull();
	});
	test("accepts portable integer boundaries without clamping", () => {
		expect(
			parseProjectTransactionPayload(
				payload([
					{
						op: "scene.reorder",
						fromIndex: -Number.MAX_SAFE_INTEGER,
						toIndex: Number.MAX_SAFE_INTEGER,
					},
					{ op: "project.update-settings", updates: { width: 4_294_967_295 } },
					{
						op: "project.update-metadata",
						updates: { updatedAtMs: Number.MAX_SAFE_INTEGER },
					},
				]),
			),
		).not.toBeNull();
	});
	for (const invalid of [
		null,
		[],
		1,
		"payload",
		{},
		{ ...payload(), payloadVersion: 3 },
		{ ...payload(), payloadVersion: "1" },
		{ ...payload(), history: "group" },
		{ ...payload(), commandId: "inner" },
		{ ...payload(), expectedRevision: 0 },
		{ ...payload(), future: true },
		payload([]),
		payload(Array.from({ length: 1025 }, () => ({ op: "scene.repair" }))),
	]) {
		test(`rejects malformed envelope ${JSON.stringify(invalid)?.slice(0, 100)}`, () => {
			expect(parseProjectTransactionPayload(invalid)).toBeNull();
		});
	}
	test("accepts exactly 1024 operations", () => {
		expect(
			parseProjectTransactionPayload(
				payload(Array.from({ length: 1024 }, () => ({ op: "scene.repair" }))),
			),
		).not.toBeNull();
	});
	for (const operation of operations) {
		for (const extra of [
			{ unknown: true },
			{ commandId: "inner" },
			{ expectedRevision: 0 },
		]) {
			test(`rejects extra ${Object.keys(extra)[0]} on ${operation.op}`, () =>
				rejectOperation({ ...operation, ...extra }));
		}
		for (const key of Object.keys(operation).filter(
			(key) => key !== "op" && key !== "createMain",
		)) {
			test(`requires ${operation.op}.${key}`, () => {
				const invalid: Record<string, unknown> = { ...operation };
				delete invalid[key];
				rejectOperation(invalid);
			});
		}
	}
	for (const invalid of [
		null,
		[],
		"op",
		{ op: "scene.unknown" },
		{ op: "scene.set-current", sceneId: "" },
		{ ...operations[0], mainTrackId: "" },
		{ ...operations[0], name: null },
		{ ...operations[0], isMain: 1 },
		{ ...operations[2], name: 4 },
		{ op: "scene.remove", sceneIds: [] },
		{ op: "scene.remove", sceneIds: ["a", "a"] },
		{ op: "scene.remove", sceneIds: [""] },
		{ op: "scene.remove", sceneIds: [1] },
		{
			op: "scene.remove",
			sceneIds: Array.from({ length: 1025 }, (_, i) => `scene-${i}`),
		},
		{ op: "scene.reorder", fromIndex: 0.5, toIndex: 0 },
		{ op: "scene.reorder", fromIndex: 0, toIndex: Number.MAX_SAFE_INTEGER + 1 },
		{ op: "scene.repair", createMain: null },
		{
			op: "scene.repair",
			createMain: {
				sceneId: "s",
				mainTrackId: "t",
				createdAt: timestamp,
				updatedAt: timestamp,
				name: "forbidden",
			},
		},
	]) {
		test(`rejects malformed operation ${JSON.stringify(invalid)?.slice(0, 120)}`, () =>
			rejectOperation(invalid));
	}
	for (const invalid of [
		null,
		[],
		"settings",
		{},
		{ unknown: 1 },
		{ width: "1920" },
		{ width: 0 },
		{ height: -1 },
		{ frameRateNumerator: 4_294_967_296 },
		{ frameRateDenominator: 1.5 },
		{ background: null },
		{ background: [] },
		{ canvasSizeMode: "auto" },
		{ originalCanvasSize: { width: 0, height: 1 } },
		{ lastCustomCanvasSize: { width: 1 } },
		{ originalCanvasSize: "canvas" },
		{ extensions: [] },
		{ extensions: null },
	]) {
		test(`rejects malformed settings ${JSON.stringify(invalid)}`, () =>
			rejectOperation({ op: "project.update-settings", updates: invalid }));
	}
	for (const invalid of [
		null,
		[],
		{},
		{ title: null },
		{ updatedAtMs: -1 },
		{ updatedAtMs: 1.5 },
		{ updatedAtMs: Number.MAX_SAFE_INTEGER + 1 },
		{ createdAtMs: 1 },
		{ host: {} },
		{ title: "ok", unknown: true },
	]) {
		test(`rejects malformed metadata ${JSON.stringify(invalid)}`, () =>
			rejectOperation({ op: "project.update-metadata", updates: invalid }));
	}
	for (const invalid of [
		"2026-02-30T12:34:56.789Z",
		"2026-10-20T24:00:00Z",
		"2026-10-20T12:34:60Z",
		"2026-10-20",
		"2026-10-20T12:34:56+00:00",
		"2026-10-20T12:34:56.7Z",
		"2026-10-20T12:34:56.7890Z",
		0,
		null,
	]) {
		test(`rejects nonportable UTC timestamp ${invalid}`, () => {
			rejectOperation({ ...operations[0], createdAt: invalid });
			rejectOperation({ ...operations[2], updatedAt: invalid });
		});
	}
	test("accepts exact seconds, leap days, and millisecond timestamps", () => {
		for (const value of [
			"2024-02-29T00:00:00Z",
			"2000-02-29T23:59:59.000Z",
			timestamp,
		]) {
			expect(
				parseProjectTransactionPayload(
					payload([{ ...operations[0], createdAt: value, updatedAt: value }]),
				),
			).not.toBeNull();
		}
	});
	for (const invalid of [
		{ ...scene, sceneId: "" },
		{ ...scene, ownerFeatureId: "other" },
		{ ...scene, payloadSchemaVersion: 2 },
		{ ...scene, payloadHash: null },
		{ ...scene, payload: null },
		{ ...scene, payload: { id: "different" } },
		{ ...scene, payload: { scenePayload: null } },
		{
			...scene,
			payload: {
				ownerFeatureId: "other",
				payloadSchemaVersion: 1,
				scenePayload: scene.payload,
			},
		},
		{
			...scene,
			payload: {
				ownerFeatureId: "rimecut.timeline",
				payloadSchemaVersion: 2,
				scenePayload: scene.payload,
			},
		},
	]) {
		test(`rejects malformed persisted scene ${JSON.stringify(invalid)}`, () =>
			rejectOperation({ op: "scene.insert", scene: invalid }));
	}
	test("does not interpret timeline topology or element business fields", () => {
		expect(
			parseProjectTransactionPayload(
				payload([
					{
						op: "scene.insert",
						scene: {
							...scene,
							payload: {
								id: scene.sceneId,
								tracks: "native validates inspected topology",
								order: -100,
							},
						},
					},
				]),
			),
		).not.toBeNull();
	});
	test("rejects nonportable values anywhere, including persisted unknown fields", () => {
		class RuntimeHandle {
			value = 1;
		}
		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		for (const value of [
			new Uint8Array([1]),
			new ArrayBuffer(2),
			new RuntimeHandle(),
			new Date(timestamp),
			undefined,
			NaN,
			Infinity,
			Number.MAX_SAFE_INTEGER + 1,
			1e100,
			1n,
			() => 1,
			Symbol("runtime"),
			cycle,
			"data:image/png;base64,AA==",
			"data:application/octet-stream;base64,AA==",
			{ nativeHandle: 1 },
			{ pixels: [1, 2] },
			{ buffer: "runtime" },
		]) {
			rejectOperation({
				op: "project.update-settings",
				updates: { extensions: { value } },
			});
			rejectOperation({
				op: "scene.insert",
				scene: { ...scene, future: value },
			});
		}
	});
});

describe("project transaction nested wire boundaries", () => {
	test("rejects primitive substitutions and missing required createMain fields", () => {
		for (const key of ["sceneId", "mainTrackId", "createdAt", "updatedAt"]) {
			const main: Record<string, unknown> = {
				sceneId: "main",
				mainTrackId: "track",
				createdAt: timestamp,
				updatedAt: timestamp,
			};
			for (const invalid of [null, 1, false, {}, []]) {
				rejectOperation({
					op: "scene.repair",
					createMain: { ...main, [key]: invalid },
				});
			}
			delete main[key];
			rejectOperation({ op: "scene.repair", createMain: main });
		}
		for (const invalid of [null, false, 0, "scene", []]) {
			rejectOperation({ op: "scene.insert", scene: invalid });
			rejectOperation({ op: "scene.repair", createMain: invalid });
		}
	});
	test("rejects missing persisted scene reference fields and inner ids", () => {
		for (const key of [
			"sceneId",
			"ownerFeatureId",
			"payloadSchemaVersion",
			"payloadHash",
			"payload",
		]) {
			const invalid: Record<string, unknown> = { ...scene };
			delete invalid[key];
			rejectOperation({ op: "scene.insert", scene: invalid });
		}
		rejectOperation({ op: "scene.insert", scene: { ...scene, payload: {} } });
		rejectOperation({
			op: "scene.insert",
			scene: { ...scene, payload: { id: 1 } },
		});
	});
	test("rejects cross-operation conditional fields", () => {
		rejectOperation({ op: "scene.repair", sceneId: "main" });
		rejectOperation({
			op: "scene.set-current",
			sceneId: "main",
			createMain: {},
		});
		rejectOperation({
			op: "scene.create",
			sceneId: "s",
			mainTrackId: "t",
			name: "n",
			isMain: false,
			createdAt: timestamp,
			updatedAt: timestamp,
			history: "none",
		});
	});
	test("rejects sparse arrays, symbol properties, and throwing accessors without throwing", () => {
		const sparse: unknown[] = [];
		sparse.length = 1;
		expect(parseProjectTransactionPayload(payload(sparse))).toBeNull();
		const symbolProperty = { ...payload(), [Symbol("hidden")]: true };
		expect(parseProjectTransactionPayload(symbolProperty)).toBeNull();
		const accessor = Object.defineProperty({}, "history", {
			enumerable: true,
			get() {
				throw new Error("runtime accessor");
			},
		});
		expect(parseProjectTransactionPayload(accessor)).toBeNull();
	});
	test("allows repeated portable references without treating them as cycles", () => {
		const shared = { future: true };
		const wire = payload([
			{
				op: "project.update-settings",
				updates: { extensions: { first: shared, second: shared } },
			},
		]);
		expect(parseProjectTransactionPayload(wire)).toEqual(wire);
	});
});
