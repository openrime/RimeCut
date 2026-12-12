import { describe, expect, test } from "bun:test";
import {
	type PresentationFrameMeta,
	presentationIndexForTimestamp,
	samplesAtPresentationIndices,
} from "../presentation-index";

class Sample {
	closed = false;
	constructor(readonly microsecondTimestamp: number) {}
	close() {
		if (this.closed) throw new Error("Sample closed twice");
		this.closed = true;
	}
}

function stream(timestamps: readonly number[]) {
	const produced: Sample[] = [];
	let closed = false;
	return {
		produced,
		get closed() {
			return closed;
		},
		async *samples() {
			try {
				for (const pts of timestamps) {
					const sample = new Sample(pts);
					produced.push(sample);
					yield sample;
				}
			} finally {
				closed = true;
			}
		},
	};
}

function metas(timestamps: readonly number[]): PresentationFrameMeta[] {
	return timestamps.map((tsUs) => ({ tsUs, timestamp: tsUs / 1_000_000 }));
}

describe("presentation frame identity", () => {
	test("preview maps skewed decoded PTS to the same display index", () => {
		const index = metas([0, 33_333, 66_667, 100_000]);
		expect(
			[524, 33_857, 67_191, 100_524].map((pts) =>
				presentationIndexForTimestamp(index, pts),
			),
		).toEqual([0, 1, 2, 3]);
	});

	test("selects 21 stride-four frames from a continuous VFR stream and releases skipped frames", async () => {
		const timestamps = Array.from(
			{ length: 83 },
			(_, i) => i * 33_333 + (i % 3) * 100,
		);
		const sink = stream(timestamps);
		const indices = Array.from({ length: 21 }, (_, i) => 1 + 4 * i);
		const selected: number[] = [];
		for await (const sample of samplesAtPresentationIndices(
			sink,
			metas(timestamps),
			indices,
			new AbortController().signal,
		)) {
			selected.push(sample.microsecondTimestamp);
			sample.close();
		}
		expect(selected).toEqual(indices.map((i) => timestamps[i]));
		expect(sink.produced).toHaveLength(82);
		expect(sink.produced.every((sample) => sample.closed)).toBe(true);
		expect(sink.closed).toBe(true);
	});

	test("rejects a missing target instead of substituting the next decoded frame", async () => {
		const sink = stream([0, 66_667]);
		const iterator = samplesAtPresentationIndices(
			sink,
			metas([0, 33_333, 66_667]),
			[1],
			new AbortController().signal,
		);
		await expect(iterator.next()).rejects.toThrow(
			"Missing presentation index 1; decoded 2",
		);
		expect(sink.produced.every((sample) => sample.closed)).toBe(true);
		expect(sink.closed).toBe(true);
	});

	test("rejects an incomplete stream and duplicate decoded identities", async () => {
		for (const timestamps of [[0], [0, 0, 33_333]]) {
			const sink = stream(timestamps);
			const iterator = samplesAtPresentationIndices(
				sink,
				metas([0, 33_333]),
				[1],
				new AbortController().signal,
			);
			await expect(iterator.next()).rejects.toThrow("[decode]");
			expect(sink.produced.every((sample) => sample.closed)).toBe(true);
			expect(sink.closed).toBe(true);
		}
	});

	test("abort closes an in-flight skipped sample and the decoder stream", async () => {
		const abort = new AbortController();
		const sink = stream([0, 33_333, 66_667]);
		const iterator = samplesAtPresentationIndices(
			sink,
			metas([0, 33_333, 66_667]),
			[0, 2],
			abort.signal,
		);
		const first = await iterator.next();
		first.value?.close();
		abort.abort();
		await expect(iterator.next()).rejects.toThrow();
		expect(sink.produced.every((sample) => sample.closed)).toBe(true);
		expect(sink.closed).toBe(true);
	});
});
