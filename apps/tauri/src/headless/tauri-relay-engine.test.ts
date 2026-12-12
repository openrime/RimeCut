import { describe, expect, test } from "bun:test";
import {
	HEADLESS_API_VERSION,
	type ProjectDocument,
	type SessionEvent,
	type SessionDescriptor,
} from "@rimecut/api/headless";
import fixture from "../../../../packages/api/__tests__/fixtures/headless-conformance.golden.json";
import {
	createTauriRelayEngine,
	type RelayMessage,
} from "./tauri-relay-engine";

class FakePort {
	readonly sent: unknown[] = [];
	private readonly listeners = new Set<
		(event: MessageEvent<RelayMessage>) => void
	>();
	closed = false;
	postMessage(message: unknown): void {
		if (this.closed) throw new Error("port closed");
		this.sent.push(message);
	}
	addEventListener(
		_type: "message",
		listener: (event: MessageEvent<RelayMessage>) => void,
	): void {
		this.listeners.add(listener);
	}
	start(): void {}
	close(): void {
		this.closed = true;
	}
	emit(message: RelayMessage): void {
		for (const listener of this.listeners)
			listener({ data: message } as MessageEvent<RelayMessage>);
	}
}

function descriptor(): SessionDescriptor {
	return {
		sessionId: "s1",
		state: "ready",
		projectId: "p1",
		revision: { counter: 0, hash: "0".repeat(64) },
		providers: {},
	};
}

describe("Tauri MessagePort relay", () => {
	test("rejects lifecycle requests explicitly when no Worker provider host exists", async () => {
		const port = new FakePort();
		const engine = createTauriRelayEngine(port);
		port.emit({
			kind: "worker-provider",
			request: {
				requestId: "native-1",
				sessionId: "s1",
				leaseId: "lease-1",
				descriptor: {
					capability: "compute.tracking.track/v1",
					providerId: "test.tracker",
					capabilityVersion: "v1",
					priority: "fallback",
					platforms: ["windows"],
				},
				operation: "acquire",
			},
		});
		await Promise.resolve();
		expect(port.sent).toContainEqual({
			id: 1,
			method: "workerProviderComplete",
			payload: {
				requestId: "native-1",
				sessionId: "s1",
				error: {
					code: "host-transport-error",
					message: "Worker provider host is unavailable",
				},
			},
		});
		engine.close();
	});
	test("uses API version, updates event revision, and rejects pending calls on close", async () => {
		const port = new FakePort();
		const engine = createTauriRelayEngine(port);
		const opening = engine.openSession({
			document: fixture.document as ProjectDocument,
		});
		port.emit({ id: 1, ok: true, value: descriptor() });
		const session = await opening;
		expect(engine.apiVersion).toBe(HEADLESS_API_VERSION);
		const listenerEvents: SessionEvent[] = [];
		session.subscribe((event) => listenerEvents.push(event));
		port.emit({
			kind: "event",
			sessionId: "s1",
			event: {
				type: "project-patched",
				revision: { counter: 4, hash: "4".repeat(64) },
				patch: { ops: [] },
			},
		});
		expect(session.describe().revision.counter).toBe(4);
		expect(listenerEvents).toHaveLength(1);
		port.emit({
			kind: "event",
			sessionId: "s1",
			event: {
				type: "project-patched",
				revision: { counter: 3, hash: "3".repeat(64) },
				patch: { ops: [] },
			},
		});
		port.emit({
			kind: "event",
			sessionId: "s1",
			event: {
				type: "project-patched",
				revision: { counter: 4, hash: "4".repeat(64) },
				patch: { ops: [] },
			},
		});
		expect(session.describe().revision.counter).toBe(4);
		expect(listenerEvents).toHaveLength(1);
		const pending = session.snapshot();
		engine.close();
		await expect(pending).rejects.toMatchObject({ code: "host-disposed" });
		await expect(session.snapshot()).rejects.toMatchObject({
			code: "session-disposed",
		});
	});

	test("dispose is idempotent and removes the session from listSessions", async () => {
		const port = new FakePort();
		const engine = createTauriRelayEngine(port);
		const opening = engine.openSession({
			document: fixture.document as ProjectDocument,
		});
		port.emit({ id: 1, ok: true, value: descriptor() });
		const session = await opening;
		const first = session.dispose();
		port.emit({ id: 2, ok: true, value: undefined });
		await first;
		await session.dispose();
		expect(engine.listSessions()).toEqual([]);
		expect(port.sent).toHaveLength(2);
	});

	test("provider selection refreshes live identities and edits keep them", async () => {
		const port = new FakePort();
		const engine = createTauriRelayEngine(port);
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
			...descriptor(),
			revision: { counter, hash: counter.toString().repeat(64) },
			providers: { [capability]: live },
			providerResolution: {
				kind: "fallback",
				reason: "unavailable",
				providers: { [capability]: live.providerId },
			},
		});
		const opening = engine.openSession({
			document: fixture.document as ProjectDocument,
		});
		port.emit({
			id: 1,
			ok: true,
			value: { ...descriptor(), providers: { [capability]: authored } },
		});
		const session = await opening;

		const selecting = session.selectProvider({
			capability,
			selection: { providerId: live.providerId, capabilityVersion: "v1" },
		});
		port.emit({
			id: 2,
			ok: true,
			value: {
				status: "applied",
				commandId: "select-1",
				nextRevision: { counter: 1, hash: "1".repeat(64) },
				patch: { ops: [] },
				document: {
					...(fixture.document as ProjectDocument),
					providers: { [capability]: authored },
				},
			},
		});
		// The second RPC is registered by selectProvider's await continuation.
		await Promise.resolve();
		port.emit({ id: 3, ok: true, value: liveDescriptor(1) });
		await selecting;
		expect(session.describe().providers).toEqual({ [capability]: live });
		expect(session.describe().providerResolution).toEqual(
			liveDescriptor(1).providerResolution,
		);

		// A later edit whose result carries authored (or empty) providers must
		// not overwrite the active identity.
		const editing = session.executeEdit({
			kind: "timeline.trim",
			commandId: "edit-1",
			expectedRevision: 1,
			sceneId: "scene",
			payload: {
				payloadVersion: 1,
				elementId: "element",
				duration: 120_000,
			},
		});
		port.emit({
			id: 4,
			ok: true,
			value: {
				status: "applied",
				commandId: "edit-1",
				nextRevision: { counter: 2, hash: "2".repeat(64) },
				patch: { ops: [] },
				document: {
					...(fixture.document as ProjectDocument),
					providers: {},
				},
			},
		});
		await editing;
		expect(session.describe().providers).toEqual({ [capability]: live });
		expect(session.describe().providerResolution).toEqual(
			liveDescriptor(1).providerResolution,
		);
		expect(
			(port.sent as Array<{ method: string }>).map(({ method }) => method),
		).toEqual(["openSession", "selectProvider", "describe", "executeEdit"]);
	});
});
