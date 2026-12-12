import { expect, test } from "bun:test";
import { ScopeService } from "./scope-service";
import type { ScopeFrame, ScopeWorkerSource } from "./types";

function harness() {
	let listener: ((frame: ScopeFrame) => void) | undefined;
	let tick: FrameRequestCallback | undefined;
	const acknowledgements: number[] = [];
	const configurations: number[] = [];
	const source: ScopeWorkerSource = {
		async configureScopes(_surface, config) {
			configurations.push(config.generation);
		},
		subscribeScopeFrames(callback) {
			listener = callback;
			return {
				unsubscribe() {
					listener = undefined;
				},
			};
		},
		acknowledgeScopeFrame(_surface, _generation, sequence) {
			acknowledgements.push(sequence);
		},
	};
	const service = new ScopeService(
		(callback) => {
			tick = callback;
			return 1;
		},
		() => {
			tick = undefined;
		},
	);
	let closed = 0;
	const frame = (sequence: number): ScopeFrame => ({
		surfaceId: "preview",
		generation: configurations.at(-1) ?? 0,
		resourceEpoch: 1,
		sequence,
		sourceRevision: 1,
		timeMicroseconds: 0,
		sourceKind: "output",
		bitmap: {
			width: 960,
			height: 320,
			close() {
				closed++;
			},
		},
	});
	return {
		service,
		source,
		frame,
		send(value: ScopeFrame) {
			listener?.(value);
		},
		tick() {
			tick?.(0);
		},
		acknowledgements,
		configurations,
		closed: () => closed,
	};
}

test("scope bitmap is presented once on RAF and acknowledged after synchronous listeners", () => {
	const h = harness();
	h.service.setWorkerSource(h.source);
	h.service.attach();
	let rendered = 0;
	h.service.subscribe("vectorscope", (result) => {
		rendered++;
		expect(result.sourceX).toBe(640);
	});
	h.send(h.frame(1));
	expect(rendered).toBe(0);
	h.tick();
	expect(rendered).toBe(1);
	expect(h.closed()).toBe(1);
	expect(h.acknowledgements).toEqual([1]);
	h.service.detach();
});

test("detaching closes and acknowledges the pending bitmap without late UI delivery", () => {
	const h = harness();
	h.service.setWorkerSource(h.source);
	h.service.attach();
	let rendered = 0;
	h.service.subscribe("rgb-parade", () => rendered++);
	h.send(h.frame(2));
	h.service.detach();
	h.tick();
	expect(rendered).toBe(0);
	expect(h.closed()).toBe(1);
	expect(h.acknowledgements).toEqual([2]);
});

test("old generations are closed immediately instead of entering the UI queue", () => {
	const h = harness();
	h.service.setWorkerSource(h.source);
	h.service.attach();
	const frame = h.frame(3);
	h.service.detach();
	h.service.attach();
	h.send(frame);
	expect(h.closed()).toBe(1);
	expect(h.acknowledgements).toEqual([3]);
	h.service.detach();
});

test("a newer expected content revision drops an already queued old bitmap", () => {
	const h = harness();
	h.service.setWorkerSource(h.source);
	h.service.attach();
	let rendered = 0;
	h.service.subscribe("rgb-parade", () => rendered++);
	h.service.expectSource(1);
	h.send(h.frame(4));
	h.service.expectSource(2);
	h.tick();
	expect(rendered).toBe(0);
	expect(h.closed()).toBe(1);
	h.service.detach();
});

test("surface replacement resets sequence admission and rejects older resource epochs", () => {
	const h = harness();
	h.service.setWorkerSource(h.source);
	h.service.attach();
	let rendered = 0;
	h.service.subscribe("rgb-parade", () => rendered++);
	h.send(h.frame(20));
	h.tick();
	h.send({ ...h.frame(1), resourceEpoch: 2 });
	h.tick();
	expect(rendered).toBe(2);
	h.send({ ...h.frame(21), resourceEpoch: 1 });
	h.tick();
	expect(rendered).toBe(2);
	expect(h.closed()).toBe(3);
	h.service.detach();
});
