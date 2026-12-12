/**
 * Wire-contract test for `TauriHeadlessEngine`
 * (docs/rimecut-refactor.md §14.3.5 slice 1).
 *
 * The test injects a fake `invoke` that dispatches to a real
 * `InMemoryHeadlessEngine` (the TypeScript reference) so the whole
 * Web ↔ Tauri boundary is exercised without a live Tauri runtime.
 * We assert three invariants:
 *   1. TauriHeadlessEngine calls the exact command names registered by
 *      `apps/tauri/src-tauri/src/headless/mod.rs` (`headless_*`).
 *   2. The command args match the Rust command signatures (camelCase
 *      keys, no accidental snake_case leaks).
 *   3. Running the shared golden fixture through the adapter produces
 *      the same command status + revision counter sequence the
 *      reference implementations agree on (§14.3.6 parity).
 *
 * IPC BOUNDARY CONSTRAINT: this test also asserts that
 * `SessionRenderResult.frames` never contains a pixel byte array —
 * the wire shape only carries `OpaqueFrameHandle` metadata. If the
 * Tauri host or the adapter ever leak pixels, this assertion fails
 * and the Rust-side byte-quota guard rejects the payload at runtime.
 */
import { describe, expect, test } from "bun:test";
import type {
	HeadlessSession,
	ProjectCommand,
	ProjectDocument,
	SessionOpenOptions,
	SessionRenderRequest,
	SessionDescriptor,
} from "@rimecut/api/headless";
import { createInMemoryEngine } from "@rimecut/api/headless/host";
import { TauriHeadlessEngine, type TauriInvoke } from "./tauri-engine";
import fixture from "../../../../packages/api/__tests__/fixtures/headless-conformance.golden.json";

interface Recorded {
	readonly cmd: string;
	readonly args?: Record<string, unknown>;
}

async function withFakeInvoke(): Promise<{
	engine: TauriHeadlessEngine;
	calls: Recorded[];
}> {
	const backing = createInMemoryEngine();
	const sessions = new Map<string, HeadlessSession>();
	const calls: Recorded[] = [];
	const invoke: TauriInvoke = async <T>(
		cmd: string,
		args?: Record<string, unknown>,
	): Promise<T> => {
		calls.push({ cmd, args });
		switch (cmd) {
			case "headless_open_session": {
				const options = (args as { options: SessionOpenOptions }).options;
				const session = await backing.openSession(options);
				await session.attachSurface({
					surfaceId: "preview",
					kind: "headless-texture",
					width: 320,
					height: 180,
					version: 1,
				});
				sessions.set(session.describe().sessionId, session);
				return session.describe() as unknown as T;
			}
			case "headless_apply": {
				const { sessionId, command } = args as {
					sessionId: string;
					command: ProjectCommand;
				};
				const session = sessions.get(sessionId);
				if (!session) throw new Error(`no session ${sessionId}`);
				return (await session.apply(command)) as unknown as T;
			}
			case "headless_render": {
				const { request } = args as { request: SessionRenderRequest };
				const session = sessions.get(request.sessionId);
				if (!session) throw new Error(`no session ${request.sessionId}`);
				return (await session.render(request)) as unknown as T;
			}
			case "headless_describe": {
				const { sessionId } = args as { sessionId: string };
				const session = sessions.get(sessionId);
				if (!session) throw new Error(`no session ${sessionId}`);
				return session.describe() as unknown as T;
			}
			case "headless_dispose": {
				const { sessionId } = args as { sessionId: string };
				const session = sessions.get(sessionId);
				if (!session) throw new Error(`no session ${sessionId}`);
				await session.dispose();
				sessions.delete(sessionId);
				return undefined as unknown as T;
			}
			default:
				throw new Error(`unexpected command ${cmd}`);
		}
	};
	return {
		engine: new TauriHeadlessEngine({ invoke, capabilities: [] }),
		calls,
	};
}

describe("§14.3.5 TauriHeadlessEngine wire contract", () => {
	test("openSession dispatches exactly headless_open_session with camelCase options payload", async () => {
		const { engine, calls } = await withFakeInvoke();
		await engine.openSession({
			document: fixture.document as ProjectDocument,
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.cmd).toBe("headless_open_session");
		expect(calls[0]?.args).toEqual({
			options: {
				document: fixture.document as ProjectDocument,
				userProviders: {},
			},
		});
	});

	test("edit history methods emit only their Rust wire commands", async () => {
		const calls: Recorded[] = [];
		const invoke: TauriInvoke = async <T>(cmd, args) => {
			calls.push({ cmd, args });
			if (cmd === "headless_open_session") {
				return {
					sessionId: "wire-session",
					state: "ready",
					projectId: "project",
					revision: { counter: 0, hash: "0".repeat(64) },
					providers: {},
				} as T;
			}
			if (
				cmd === "headless_begin_edit_group" ||
				cmd === "headless_end_edit_group"
			) {
				return undefined as T;
			}
			return {
				status: "failed",
				error: { code: "edit-command-unsupported", message: "wire test" },
			} as T;
		};
		const engine = new TauriHeadlessEngine({ invoke, capabilities: [] });
		const session = await engine.openSession({
			document: fixture.document as ProjectDocument,
		});
		const command = {
			kind: "timeline.trim" as const,
			commandId: "wire-trim",
			expectedRevision: 0,
			sceneId: "scene",
			payload: {
				payloadVersion: 1 as const,
				elementId: "element",
				duration: 120_000,
			},
		};
		await session.executeEdit(command);
		await session.undoEdit();
		await session.redoEdit();
		await session.beginEditGroup("group");
		await session.endEditGroup();
		expect(calls.map(({ cmd }) => cmd)).toEqual([
			"headless_open_session",
			"headless_execute_edit",
			"headless_undo_edit",
			"headless_redo_edit",
			"headless_begin_edit_group",
			"headless_end_edit_group",
		]);
		expect(calls[4]?.args).toEqual({
			sessionId: "wire-session",
			label: "group",
		});
	});

	test("apply, describe and dispose route through the matching headless_* commands", async () => {
		const { engine, calls } = await withFakeInvoke();
		const session = await engine.openSession({
			document: fixture.document as ProjectDocument,
		});
		const command = fixture.commands[0] as ProjectCommand;
		await session.apply(command);
		await session.dispose();
		const cmds = calls.map((entry) => entry.cmd);
		expect(cmds).toEqual([
			"headless_open_session",
			"headless_apply",
			// Provider mutations refresh the live descriptor so authored pins
			// from the command result never overwrite active identities.
			"headless_describe",
			"headless_dispose",
		]);
	});

	test("provider mutations refresh live identities while edits keep them", async () => {
		const calls: Recorded[] = [];
		const capability = "compute.tracking.track/v1";
		const authored = {
			providerId: "org.rimecut.unavailable",
			capabilityVersion: "v1",
		};
		const live = {
			providerId: "org.rimecut.public-fallback",
			capabilityVersion: "v1",
		};
		const liveDescriptor = (counter: number): SessionDescriptor => ({
			sessionId: "identity-session",
			state: "ready",
			projectId: "project",
			revision: { counter, hash: counter.toString().repeat(64) },
			providers: { [capability]: live },
			providerResolution: {
				kind: "fallback",
				reason: "unavailable",
				providers: { [capability]: live.providerId },
			},
		});
		let counter = 0;
		const invoke: TauriInvoke = async <T>(
			cmd: string,
			args?: Record<string, unknown>,
		): Promise<T> => {
			calls.push({ cmd, args });
			switch (cmd) {
				case "headless_open_session":
					return {
						sessionId: "identity-session",
						state: "ready",
						projectId: "project",
						revision: { counter: 0, hash: "0".repeat(64) },
						providers: { [capability]: authored },
					} as T;
				case "headless_select_provider":
				case "headless_apply":
				case "headless_execute_edit": {
					counter += 1;
					return {
						status: "applied",
						commandId: `command-${counter}`,
						nextRevision: {
							counter,
							hash: counter.toString().repeat(64),
						},
						patch: { ops: [] },
						document: {
							...(fixture.document as ProjectDocument),
							revision: { counter, hash: counter.toString().repeat(64) },
							providers: {},
						},
					} as T;
				}
				case "headless_describe":
					return liveDescriptor(counter) as T;
				default:
					throw new Error(`unexpected command ${cmd}`);
			}
		};
		const engine = new TauriHeadlessEngine({ invoke, capabilities: [] });
		const session = await engine.openSession({
			document: fixture.document as ProjectDocument,
		});
		expect(session.describe().providers).toEqual({ [capability]: authored });

		await session.selectProvider({
			capability,
			selection: { providerId: live.providerId, capabilityVersion: "v1" },
		});
		expect(session.describe().providers).toEqual({ [capability]: live });
		expect(session.describe().providerResolution).toEqual(
			liveDescriptor(1).providerResolution,
		);

		// An empty/edited command document must not wipe the active identity.
		await session.apply({
			kind: "project.clear-provider",
			commandId: "clear",
			expectedRevision: 1,
			payload: { capability },
		});
		expect(session.describe().providers).toEqual({ [capability]: live });
		await session.apply({
			kind: "project.update-metadata",
			commandId: "metadata",
			expectedRevision: 2,
			payload: { title: "edited" },
		});
		expect(session.describe().providers).toEqual({ [capability]: live });
		expect(session.describe().providerResolution).toEqual(
			liveDescriptor(2).providerResolution,
		);
		await session.executeEdit({
			kind: "timeline.trim",
			commandId: "edit",
			expectedRevision: 3,
			sceneId: "scene",
			payload: {
				payloadVersion: 1,
				elementId: "element",
				duration: 120_000,
			},
		});
		expect(session.describe().providers).toEqual({ [capability]: live });
		expect(calls.map(({ cmd }) => cmd)).toEqual([
			"headless_open_session",
			"headless_select_provider",
			"headless_describe",
			"headless_apply",
			"headless_describe",
			"headless_apply",
			"headless_execute_edit",
		]);
	});

	test("golden fixture round-trips through the adapter with the reference parity results", async () => {
		const { engine } = await withFakeInvoke();
		const session = await engine.openSession({
			document: fixture.document as ProjectDocument,
		});
		const statuses: string[] = [];
		const counters: number[] = [];
		for (const command of fixture.commands as readonly ProjectCommand[]) {
			const result = await session.apply(command);
			statuses.push(result.status);
			if (result.status === "applied") {
				counters.push(result.nextRevision.counter);
			}
		}
		expect(statuses).toEqual([...(fixture.expected.statuses as string[])]);
		expect(counters).toEqual([
			...(fixture.expected.revisionCounters as number[]),
		]);
	});

	test("IPC boundary: render returns only data-only OpaqueFrameHandle metadata", async () => {
		const { engine } = await withFakeInvoke();
		const session = await engine.openSession({
			document: fixture.document as ProjectDocument,
		});
		const rendered = await session.render({
			sessionId: session.describe().sessionId,
			surfaceId: "preview",
			timeMicroseconds: 0,
			width: 320,
			height: 180,
			sources: [],
		});
		for (const frame of rendered.frames) {
			// Release is an explicit host command, never a callable field.
			expect(Object.keys(frame.handle).sort()).toEqual(
				["frameId", "gpuInterop", "height", "ptsMicroseconds", "width"].sort(),
			);
		}
	});

	test("describe() mirrors the session descriptor returned by the Rust host", async () => {
		const { engine } = await withFakeInvoke();
		const session = await engine.openSession({
			document: fixture.document as ProjectDocument,
		});
		const descriptor: SessionDescriptor = session.describe();
		expect(descriptor.projectId).toBe(
			(fixture.document as ProjectDocument).projectId,
		);
		expect(descriptor.revision.counter).toBe(0);
	});

	test("failed direct export marks the job failed without requesting a result", async () => {
		const calls: Recorded[] = [];
		const invoke: TauriInvoke = async <T>(
			cmd: string,
			args?: Record<string, unknown>,
		): Promise<T> => {
			calls.push({ cmd, args });
			if (cmd === "headless_open_session") {
				return {
					sessionId: "tauri-export",
					state: "ready",
					projectId: "project",
					revision: { counter: 0, hash: "0".repeat(64) },
					providers: {},
				} as T;
			}
			if (cmd === "headless_export_start") {
				throw new Error("provider unavailable");
			}
			throw new Error(`unexpected command ${cmd}`);
		};
		const engine = new TauriHeadlessEngine({ invoke, capabilities: [] });
		const session = await engine.openSession({
			document: fixture.document as ProjectDocument,
		});
		const job = session.export({
			sessionId: session.describe().sessionId,
			jobId: "export-failed",
			sceneId: "scene",
			destination: {
				mediaId: "output",
				kind: "native-path",
				locator: "output.mp4",
			},
			startMicroseconds: 0,
			endMicroseconds: 1,
		});
		await expect(job.result()).rejects.toThrow("provider unavailable");
		expect(job.status).toBe("failed");
		expect(calls.map((entry) => entry.cmd)).toEqual([
			"headless_open_session",
			"headless_export_start",
		]);
	});
	test("project mutations wait until their native event listener is registered", async () => {
		const ready = Promise.withResolvers<() => void>();
		const calls: string[] = [];
		const invoke: TauriInvoke = async <T>(cmd: string): Promise<T> => {
			calls.push(cmd);
			if (cmd === "headless_open_session")
				return {
					sessionId: "listener-session",
					state: "ready",
					projectId: "project",
					revision: { counter: 0, hash: "0".repeat(64) },
					providers: {},
				} as T;
			return {
				status: "failed",
				commandId: "test",
				error: {
					code: "project-command-rejected",
					message: "test acknowledgement",
					detail: {},
				},
			} as T;
		};
		const engine = new TauriHeadlessEngine({
			invoke,
			listen: () => ready.promise,
			capabilities: [],
		});
		const session = await engine.openSession({
			document: fixture.document as ProjectDocument,
		});
		session.subscribe(() => {});
		const editing = session.apply(fixture.commands[0] as ProjectCommand);
		await Promise.resolve();
		expect(calls).toEqual(["headless_open_session"]);
		ready.resolve(() => {});
		await editing;
		expect(calls).toEqual(["headless_open_session", "headless_apply"]);
		await session.dispose();
	});
});
test("post-dispose operations reject consistently, including releaseFrame and subscribe", async () => {
	const { engine } = await withFakeInvoke();
	const session = await engine.openSession({
		document: fixture.document as ProjectDocument,
	});
	await session.dispose();
	expect(() => session.releaseFrame("frame")).toThrow();
	expect(() => session.subscribe(() => {})).toThrow();
});
