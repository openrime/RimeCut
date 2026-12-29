import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { sourceInstanceKey } from "@rimecut/api/plugin";
import type { MediaSource } from "@rimecut/api";
import { NativeProducer } from "../native-producer";
import * as pipelineModule from "../init-pipeline";
import { VideoCache } from "../service";

const source: MediaSource = {
	kind: "file",
	file: new File([], "synthetic.mp4"),
};
const producers: NativeProducer[] = [];
const released: NativeProducer[] = [];
let readGate: Promise<void> | undefined;
let entered: (() => void) | undefined;
let initGate: Promise<void> | undefined;
let initEntered: (() => void) | undefined;
let initSpy: ReturnType<typeof spyOn<typeof pipelineModule, "initPipeline">>;
beforeEach(() => {
	producers.length = 0;
	released.length = 0;
	readGate = undefined;
	entered = undefined;
	initGate = undefined;
	initEntered = undefined;
	initSpy = spyOn(pipelineModule, "initPipeline").mockImplementation(
		async () => {
			const producer = new NativeProducer({
				mediaId: "synthetic",
				path: "synthetic.mp4",
			});
			producers.push(producer);
			const release = producer.release.bind(producer);
			producer.release = async () => {
				if (!released.includes(producer)) released.push(producer);
				await release();
			};
			producer.sampleAt = async () => {
				entered?.();
				await readGate;
				return null;
			};
			initEntered?.();
			await initGate;
			return {
				producer,
				frameRate: 30,
				frameCount: 300,
				isDualTrack: false,
				rotation: 0,
			};
		},
	);
});
afterEach(() => initSpy.mockRestore());

test("jobs and overlapping occurrences own independent pipelines and retire only unused sessions", async () => {
	const a = VideoCache.createExportSession();
	const b = VideoCache.createExportSession();
	const request = {
		mediaId: "asset",
		source,
		time: 1,
		instanceKey: sourceInstanceKey("export", "clip"),
	};
	a.beginFrame?.();
	b.beginFrame?.();
	await a.getExactFrameAt(request);
	await a.getExactFrameAt({
		...request,
		instanceKey: sourceInstanceKey("export", "overlap"),
		time: 5,
	});
	await b.getExactFrameAt(request);
	expect(producers).toHaveLength(3);
	a.beginFrame?.();
	await a.getExactFrameAt(request);
	await a.retireUnusedAfterFrame?.();
	expect(released).toEqual([producers[1]]);
	await a.dispose();
	expect(released).toHaveLength(2);
	expect(released).not.toContain(producers[2]);
	await b.dispose();
	expect(released).toHaveLength(3);
});

test.each([
	"read",
	"open",
])("owner release drains gated %s without resurrecting it or closing sibling", async (phase) => {
	const cache = VideoCache.createExportSession();
	const sibling = {
		mediaId: "asset",
		source,
		time: 2,
		instanceKey: sourceInstanceKey("owner-extra", "clip"),
	};
	await cache.getExactFrameAt(sibling);
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	if (phase === "read") {
		readGate = gate.promise;
		entered = started.resolve;
	} else {
		initGate = gate.promise;
		initEntered = started.resolve;
	}
	const request = {
		...sibling,
		instanceKey: sourceInstanceKey("owner", "clip"),
	};
	const pending = cache.getExactFrameAt(request);
	await started.promise;
	let done = false;
	const retirement = cache.releaseSourceOwner("owner");
	const drained = Promise.resolve(retirement).then(() => {
		done = true;
	});
	await Promise.resolve();
	expect(done).toBe(false);
	expect(await cache.getExactFrameAt(request)).toBeNull();
	gate.resolve();
	expect(await pending).toBeNull();
	await drained;
	expect(released).not.toContain(producers[0]);
	await cache.dispose();
	expect(released).toContain(producers[0]);
});
