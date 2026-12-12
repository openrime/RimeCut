import { test, expect } from "bun:test";
import {
	TauriHeadlessEngine,
	type TauriEventListen,
	type TauriEventUnlisten,
} from "./tauri-engine";
import type { ProjectDocument, SessionEvent } from "@rimecut/api/headless";

const document: ProjectDocument = {
	projectId: "prj-events",
	schemaVersion: 2,
	revision: { counter: 0, hash: "0".repeat(64) },
	metadata: {
		title: "events",
		createdAtMs: 0,
		updatedAtMs: 0,
		host: { platform: "web", appVersion: "0.4.0" },
	},
	providers: {},
	timeline: {
		durationMicroseconds: 1,
		frameRateNumerator: 30,
		frameRateDenominator: 1,
		sampleRate: 48000,
		channels: 2,
	},
	scenes: [],
};

test("subscribe dispatches Tauri events without polling timers", async () => {
	type Handler = (payload: { sessionId: string; event: SessionEvent }) => void;
	const handlers = new Map<string, Handler>();
	let unlistened = 0;
	const listen: TauriEventListen = async (event, handler) => {
		handlers.set(event, handler as Handler);
		const unlisten: TauriEventUnlisten = async () => {
			handlers.delete(event);
			unlistened += 1;
		};
		return unlisten;
	};
	const invoke = async <T>(cmd: string): Promise<T> => {
		if (cmd === "headless_open_session") {
			return {
				sessionId: "sess-1",
				state: "ready",
				projectId: "prj-events",
				revision: { counter: 0, hash: "0".repeat(64) },
				providers: {},
			} as unknown as T;
		}
		if (cmd === "headless_dispose") return undefined as T;
		throw new Error(`unexpected ${cmd}`);
	};

	const engine = new TauriHeadlessEngine({ invoke, listen, capabilities: [] });
	const session = await engine.openSession({ document });
	const received: SessionEvent[] = [];
	const subscription = session.subscribe((event) => received.push(event));
	const handler = handlers.get("rimecut:headless:session:sess-1");
	expect(handler).toBeDefined();
	handler?.({
		sessionId: "sess-1",
		event: { type: "state-changed", next: "ready" },
	});
	expect(received).toEqual([{ type: "state-changed", next: "ready" }]);
	subscription.unsubscribe();
	await Promise.resolve();
	await Promise.resolve();
	expect(unlistened).toBe(1);
});
