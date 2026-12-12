type EditTrace = {
	worker: number;
	direction: "request" | "response";
	id: number;
	method: string;
	payload?: unknown;
	response?: unknown;
};

type TraceWindow = Window & {
	__rimecutE2eWorkerTrace?: () => { entries: EditTrace[]; overflow: boolean };
};

/** Observes the real Worker wire; forwards the original call without altering it. */
export async function observeWorkerEdits(): Promise<void> {
	await browser.execute(() => {
		const target = window as TraceWindow;
		if (target.__rimecutE2eWorkerTrace)
			throw new Error("Worker observer already installed");
		const entries: EditTrace[] = [];
		let overflow = false;
		let nextWorker = 0;
		const workers = new WeakMap<
			Worker,
			{ id: number; pending: Map<number, string> }
		>();
		const original = Worker.prototype.postMessage;
		function record(entry: EditTrace) {
			if (entries.length >= 10000) {
				overflow = true;
				return;
			}
			entries.push(structuredClone(entry));
		}
		Worker.prototype.postMessage = function (
			messageValue: unknown,
			transferOrOptions?: Transferable[] | StructuredSerializeOptions,
		) {
			const message = messageValue;
			if (
				message &&
				typeof message === "object" &&
				"id" in message &&
				typeof message.id === "number" &&
				"method" in message &&
				typeof message.method === "string"
			) {
				let state = workers.get(this);
				if (!state) {
					state = { id: ++nextWorker, pending: new Map() };
					workers.set(this, state);
					const owner = state;
					this.addEventListener("message", (event: MessageEvent) => {
						const response: unknown = event.data;
						if (
							!response ||
							typeof response !== "object" ||
							!("kind" in response) ||
							response.kind !== "response" ||
							!("id" in response) ||
							typeof response.id !== "number"
						)
							return;
						const method = owner.pending.get(response.id);
						if (!method) return;
						owner.pending.delete(response.id);
						record({
							worker: owner.id,
							direction: "response",
							id: response.id,
							method,
							response,
						});
					});
				}
				if (
					[
						"apply",
						"executeEdit",
						"undoEdit",
						"redoEdit",
						"beginEditGroup",
						"endEditGroup",
						"dispose",
					].includes(message.method)
				) {
					state.pending.set(message.id, message.method);
					record({
						worker: state.id,
						direction: "request",
						id: message.id,
						method: message.method,
						payload: "payload" in message ? message.payload : undefined,
					});
				}
			}
			return Reflect.apply(original, this, [messageValue, transferOrOptions]);
		};
		Object.defineProperty(target, "__rimecutE2eWorkerTrace", {
			value: () => ({ entries: structuredClone(entries), overflow }),
			configurable: true,
		});
	});
}

export async function readWorkerEdits() {
	return browser.execute(() => {
		const target = window as TraceWindow;
		const read = target.__rimecutE2eWorkerTrace;
		if (!read) throw new Error("Worker observer not installed");
		const trace = read();
		if (trace.overflow)
			throw new Error("Worker evidence truncated at 10000 entries");
		return trace.entries;
	});
}

export async function expectSettledWorkerEdit(start: number, kind: string) {
	await browser.waitUntil(
		async () => {
			const trace = (await readWorkerEdits()).slice(start);
			return trace.some(
				(entry) =>
					entry.direction === "response" && entry.method === "executeEdit",
			);
		},
		{
			timeout: 30000,
			timeoutMsg: `no actual Worker executeEdit response for ${kind}`,
		},
	);
	const trace = (await readWorkerEdits()).slice(start);
	const requests = trace.filter((entry) => entry.direction === "request");
	const edits = requests.filter((entry) => entry.method === "executeEdit");
	expect(edits).toHaveLength(1);
	const payload = edits[0].payload;
	if (!payload || typeof payload !== "object" || !("command" in payload))
		throw new Error("edit payload missing command");
	const command = payload.command;
	if (!command || typeof command !== "object" || !("kind" in command))
		throw new Error("edit command missing kind");
	expect(command.kind).toBe(kind);
	for (const entry of requests.filter(
		(request) => request.method === "apply",
	)) {
		const coarse = entry.payload;
		if (!coarse || typeof coarse !== "object" || !("command" in coarse))
			throw new Error("apply payload missing command");
		const applied = coarse.command;
		if (!applied || typeof applied !== "object" || !("kind" in applied))
			throw new Error("apply command missing kind");
		expect(["project.upsert-scene", "project.commit-timeline"]).not.toContain(
			applied.kind,
		);
	}
	const response = trace.find(
		(entry) =>
			entry.direction === "response" &&
			entry.worker === edits[0].worker &&
			entry.id === edits[0].id,
	)?.response;
	if (
		!response ||
		typeof response !== "object" ||
		!("ok" in response) ||
		!("value" in response)
	)
		throw new Error("missing Worker edit response");
	expect(response.ok).toBe(true);
	const value = response.value;
	if (!value || typeof value !== "object" || !("status" in value))
		throw new Error("missing edit outcome");
	expect(value.status).toBe("applied");
}
