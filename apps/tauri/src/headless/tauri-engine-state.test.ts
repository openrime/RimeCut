import { describe, expect, test } from "bun:test";
import type {
	ProjectCommand,
	ProjectDocument,
	SessionEvent,
	TimelineEditCommand,
	TimelineEditResult,
} from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import fixture from "../../../../packages/api/__tests__/fixtures/headless-conformance.golden.json";
import {
	decodeStateResponse,
	TauriHeadlessEngine,
	type TauriInvoke,
} from "./tauri-engine";

describe("bulk Headless state response decoding", () => {
	for (const transport of [
		"ArrayBuffer",
		"Uint8Array",
		"number[]",
		"object",
	] as const) {
		test(`${transport} preserves large state, edit failures, and revisions`, async () => {
			const document: ProjectDocument = {
				...fixture.document,
				metadata: {
					...fixture.document.metadata,
					title: "旧项目 🎬".repeat(40_000),
				},
			};
			const backing = await createInMemoryEngine().openSession({ document });
			const editFailure: TimelineEditResult = {
				status: "failed",
				commandId: "trim",
				error: {
					code: "edit-command-unsupported",
					message: "not supported",
					detail: { legacyCanonicalBundle: "文档".repeat(160_000) },
				},
			};
			let editResponse: TimelineEditResult = editFailure;
			const wire = (value: unknown): unknown => {
				if (transport === "object") return value;
				const bytes = new TextEncoder().encode(JSON.stringify(value));
				expect(bytes.byteLength).toBeGreaterThan(256 * 1024);
				if (transport === "ArrayBuffer") return bytes.buffer;
				if (transport === "number[]") return Array.from(bytes);
				const padded = new Uint8Array(bytes.length + 6);
				padded.fill(255);
				padded.set(bytes, 3);
				return padded.subarray(3, bytes.length + 3);
			};
			const invoke: TauriInvoke = async <T>(
				cmd: string,
				args?: Record<string, unknown>,
			): Promise<T> => {
				switch (cmd) {
					case "headless_open_session":
						return backing.describe() as T;
					case "headless_snapshot":
						return wire(await backing.snapshot()) as T;
					case "headless_apply":
						return wire(
							await backing.apply(args?.command as ProjectCommand),
						) as T;
					case "headless_execute_edit":
					case "headless_undo_edit":
					case "headless_redo_edit":
						return wire(editResponse) as T;
					default:
						throw new Error(`unexpected command ${cmd}`);
				}
			};
			const session = await new TauriHeadlessEngine({
				invoke,
				capabilities: [],
			}).openSession({ document });
			expect(await session.snapshot()).toEqual(await backing.snapshot());
			const result = await session.apply({
				...fixture.commands[1],
				expectedRevision: 0,
			} as ProjectCommand);
			expect(result.status).toBe("applied");
			if (result.status !== "applied") throw new Error("expected applied");
			expect(result.document).toEqual(await backing.snapshot());
			expect(session.describe().revision).toEqual(result.nextRevision);
			// The failed edit envelope (including large detail) must not become
			// a rejection or advance the already-committed descriptor revision.
			const command: TimelineEditCommand = {
				kind: "timeline.trim",
				commandId: "trim",
				expectedRevision: 1,
				sceneId: "scene",
				payload: { payloadVersion: 1, elementId: "element", duration: 120_000 },
			};
			expect(await session.executeEdit(command)).toEqual(editFailure);
			expect(await session.undoEdit()).toEqual(editFailure);
			expect(await session.redoEdit()).toEqual(editFailure);
			expect(session.describe().revision).toEqual(result.nextRevision);
			editResponse = {
				...result,
				status: "applied",
				undoToken: "history-token",
				nextRevision: {
					counter: result.nextRevision.counter + 1,
					hash: "1".repeat(64),
				},
			};
			for (const edit of [
				() => session.executeEdit(command),
				() => session.undoEdit(),
				() => session.redoEdit(),
			]) {
				expect(await edit()).toEqual(editResponse);
				expect(session.describe().revision).toEqual(editResponse.nextRevision);
			}
		});
	}

	test("plain byte arrays validate without coercion and reject malformed wire data", () => {
		for (const invalid of [
			[256],
			[-1],
			[1.5],
			[NaN],
			[Infinity],
			[123, "125"],
			[123, null],
			[123, {}],
		]) {
			expect(() => decodeStateResponse("headless_snapshot", invalid)).toThrow(
				TypeError,
			);
		}
		// Intentionally absent index: undefined would test a different layout.
		const sparse = Array<number>(3);
		sparse[0] = 123;
		sparse[2] = 125;
		expect(() => decodeStateResponse("headless_snapshot", sparse)).toThrow(
			TypeError,
		);
		expect(() => decodeStateResponse("headless_snapshot", [255])).toThrow(
			TypeError,
		);
		expect(() => decodeStateResponse("headless_snapshot", [123])).toThrow(
			SyntaxError,
		);
	});

	test("allowlisted commands decode bytes but preserve object/event array mocks", () => {
		const events = [{ type: "state-changed", next: "ready" }];
		const empty: unknown[] = [];
		for (const cmd of [
			"headless_snapshot",
			"headless_apply",
			"headless_select_provider",
			"headless_execute_edit",
			"headless_undo_edit",
			"headless_redo_edit",
			"headless_drain_events",
		]) {
			const value =
				cmd === "headless_drain_events" ? events : { status: "failed" };
			const bytes = Array.from(new TextEncoder().encode(JSON.stringify(value)));
			expect(decodeStateResponse(cmd, bytes)).toEqual(value);
			expect(decodeStateResponse(cmd, events)).toBe(events);
			expect(decodeStateResponse(cmd, empty)).toBe(empty);
			expect(decodeStateResponse(cmd, value)).toBe(value);
		}
		for (const value of [[123], new Uint8Array([123]), new ArrayBuffer(1)]) {
			expect(decodeStateResponse("headless_render", value)).toBe(value);
			expect(decodeStateResponse("headless_describe", value)).toBe(value);
		}
	});

	test("malformed bytes reject and native structured rejections are unchanged", async () => {
		const document = fixture.document as ProjectDocument;
		const backing = await createInMemoryEngine().openSession({ document });
		const nativeError = { code: "session-not-found", message: "gone" };
		let response: ArrayBuffer | Uint8Array = new TextEncoder().encode("{");
		let reject = false;
		const invoke: TauriInvoke = async <T>(cmd: string): Promise<T> => {
			if (cmd === "headless_open_session") return backing.describe() as T;
			if (reject) throw nativeError;
			return response as T;
		};
		const session = await new TauriHeadlessEngine({
			invoke,
			capabilities: [],
		}).openSession({ document });
		await expect(session.snapshot()).rejects.toBeInstanceOf(SyntaxError);
		response = new Uint8Array([255]);
		await expect(session.snapshot()).rejects.toBeInstanceOf(TypeError);
		reject = true;
		await expect(session.snapshot()).rejects.toBe(nativeError);
	});
});

test("committed provider cleanup failure refreshes the authoritative disposed descriptor", async () => {
	const document = structuredClone(fixture.document);
	let current = {
		sessionId: "committed",
		state: "ready",
		projectId: document.projectId,
		revision: document.revision,
		providers: document.providers,
	};
	const failure = {
		status: "failed",
		commandId: "switch-set",
		error: {
			code: "provider-runtime-error",
			message: "retired lease cleanup failed",
			detail: { committed: true, revision: 1 },
		},
	};
	const invoke: TauriInvoke = async <T>(command: string): Promise<T> => {
		if (command === "headless_open_session") return current as T;
		if (command === "headless_apply") {
			current = {
				...current,
				state: "disposed",
				revision: { counter: 1, hash: "a".repeat(64) },
			};
			return failure as T;
		}
		if (command === "headless_describe") return current as T;
		throw new Error("unexpected command " + command);
	};
	const session = await new TauriHeadlessEngine({
		invoke,
		capabilities: [],
	}).openSession({ document });
	const result = await session.apply({
		kind: "project.set-providers",
		commandId: "switch-set",
		expectedRevision: 0,
		payload: {
			providers: {
				"runtime.media.codec/v1": {
					providerId: "org.test.next",
					capabilityVersion: "v1",
				},
			},
		},
	});
	expect(result).toEqual(failure);
	expect(session.describe().revision.counter).toBe(1);
	expect(session.describe().state).toBe("disposed");
});

test("out-of-band runtime fallback mirrors the entire committed pair before notifying listeners", async () => {
	const document = structuredClone(fixture.document);
	document.providers = {
		"runtime.media.codec/v1": {
			providerId: "org.test.native",
			capabilityVersion: "v1",
		},
		"runtime.gpu.device/v1": {
			providerId: "org.test.native",
			capabilityVersion: "v1",
		},
	};
	let receive:
		| ((payload: { sessionId: string; event: SessionEvent }) => void)
		| undefined;
	const engine = new TauriHeadlessEngine({
		capabilities: [],
		invoke: async <T>(): Promise<T> =>
			({
				sessionId: "fallback",
				state: "ready",
				projectId: document.projectId,
				revision: document.revision,
				providers: document.providers,
				providerResolution: {
					kind: "resolved",
					providers: {
						"runtime.media.codec/v1": "org.test.native",
						"runtime.gpu.device/v1": "org.test.native",
					},
				},
			}) as T,
		listen: async <T>(_event: string, listener: (payload: T) => void) => {
			receive = listener as typeof receive;
			return () => {};
		},
	});
	const session = await engine.openSession({ document });
	let observed: unknown;
	session.subscribe(() => {
		observed = session.describe().providers;
	});
	await Promise.resolve();
	if (!receive) throw new Error("event listener missing");
	receive({
		sessionId: "fallback",
		event: {
			type: "project-patched",
			revision: { counter: 1, hash: "a".repeat(64) },
			patch: {
				ops: [
					{
						op: "replace",
						path: "/providers/runtime.media.codec~1v1",
						value: { providerId: "org.test.web", capabilityVersion: "v1" },
					},
					{
						op: "replace",
						path: "/providers/runtime.gpu.device~1v1",
						value: { providerId: "org.test.web", capabilityVersion: "v1" },
					},
				],
			},
		},
	});
	expect(session.describe().providerResolution?.providers).toEqual({
		"runtime.media.codec/v1": "org.test.web",
		"runtime.gpu.device/v1": "org.test.web",
	});
	expect(observed).toEqual({
		"runtime.media.codec/v1": {
			providerId: "org.test.web",
			capabilityVersion: "v1",
		},
		"runtime.gpu.device/v1": {
			providerId: "org.test.web",
			capabilityVersion: "v1",
		},
	});
});
