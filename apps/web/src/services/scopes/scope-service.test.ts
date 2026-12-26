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

test("synchronous session-disposed during teardown neither throws nor poisons subsequent project sessions", () => {
	let firstDisposed = false;
	let firstListener: ((frame: ScopeFrame) => void) | undefined;
	const firstSource: ScopeWorkerSource = {
		configureScopes() {
			if (firstDisposed) throw new Error("session-disposed");
			return Promise.resolve();
		},
		subscribeScopeFrames(callback) {
			if (firstDisposed) throw new Error("session-disposed");
			firstListener = callback;
			return {
				unsubscribe() {
					firstListener = undefined;
				},
			};
		},
		acknowledgeScopeFrame() {
			if (firstDisposed) throw new Error("session-disposed");
		},
	};

	let tick: FrameRequestCallback | undefined;
	const service = new ScopeService(
		(callback) => {
			tick = callback;
			return 1;
		},
		() => {
			tick = undefined;
		},
	);

	service.setWorkerSource(firstSource);
	service.attach();
	let delivered = 0;
	service.subscribe("vectorscope", () => {
		delivered++;
	});
	let closed = 0;
	firstListener?.({
		surfaceId: "preview",
		generation: 2,
		resourceEpoch: 1,
		sequence: 1,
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

	// Parent EditorProvider disposes the session synchronously before PreviewCanvas unmounts.
	firstDisposed = true;
	expect(() => service.setWorkerSource(null)).not.toThrow();
	expect(closed).toBe(1);

	// Binding an already-disposed source also degrades cleanly without poisoning state.
	expect(() => service.setWorkerSource(firstSource)).not.toThrow();

	// Reopening the project binds a new live WorkerSession and resumes scope delivery.
	let secondListener: ((frame: ScopeFrame) => void) | undefined;
	const secondConfigurations: Array<{ enabled: boolean; generation: number }> =
		[];
	const secondSource: ScopeWorkerSource = {
		configureScopes(_surface, config) {
			secondConfigurations.push({
				enabled: config.enabled,
				generation: config.generation,
			});
			return Promise.resolve();
		},
		subscribeScopeFrames(callback) {
			secondListener = callback;
			return {
				unsubscribe() {
					secondListener = undefined;
				},
			};
		},
		acknowledgeScopeFrame() {},
	};

	expect(() => service.setWorkerSource(secondSource)).not.toThrow();
	expect(secondConfigurations.at(-1)?.enabled).toBe(true);
	const activeGen = secondConfigurations.at(-1)?.generation ?? 0;
	secondListener?.({
		surfaceId: "preview",
		generation: activeGen,
		resourceEpoch: 1,
		sequence: 1,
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
	tick?.(0);
	expect(delivered).toBe(1);
	service.detach();
});

test("reusing a cached source signature across plain seeks advances sourceRevision and keeps presenting post-seek scope frames", () => {
	const h = harness();
	h.service.setWorkerSource(h.source);
	h.service.attach();
	let rendered = 0;
	h.service.subscribe("rgb-parade", () => rendered++);

	const cachedSignature = JSON.stringify([
		"proj-1",
		{ fps: 30 },
		"scene-1",
		1,
		"",
	]);
	const initialRevision = h.service.sourceRevision(cachedSignature);
	h.send({ ...h.frame(1), sourceRevision: initialRevision });
	h.tick();
	expect(rendered).toBe(1);

	// Plain playhead seek without modifying the document invalidates the current source.
	h.service.invalidateSource();

	// In-flight pre-seek frame with the old revision is dropped immediately.
	h.send({ ...h.frame(2), sourceRevision: initialRevision });
	h.tick();
	expect(rendered).toBe(1);

	// Post-seek render calls sourceRevision with the unchanged cached signature and must
	// obtain the new expected revision so subsequent scope frames continue updating.
	const postSeekRevision = h.service.sourceRevision(cachedSignature);
	expect(postSeekRevision).toBeGreaterThan(initialRevision);
	h.send({ ...h.frame(3), sourceRevision: postSeekRevision });
	h.tick();
	expect(rendered).toBe(2);
	expect(h.closed()).toBe(3);
	h.service.detach();
});
