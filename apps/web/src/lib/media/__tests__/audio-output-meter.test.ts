import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

type PeakReport = { epoch: number; peaks: number[] };
interface TestProcessor {
	port: { onmessage: (event: { data: { epoch: number } }) => void };
	process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

function processor() {
	let Processor: new () => TestProcessor = class {
		port = { onmessage: () => {} };
		process() {
			return false;
		}
	};
	runInNewContext(
		readFileSync("apps/web/public/audio/sample-peak-processor.js", "utf8"),
		{
			AudioWorkletProcessor: class {
				port = {
					onmessage: null,
					postMessage: (data: PeakReport) =>
						messages.push(structuredClone(data)),
				};
			},
			registerProcessor: (_name: string, value: new () => TestProcessor) => {
				Processor = value;
			},
		},
	);
	const messages: PeakReport[] = [];
	return { node: new Processor(), messages };
}

describe("sample peak worklet", () => {
	test("keeps independent L/R maxima including negative transients between reports", () => {
		const { node, messages } = processor();
		for (let i = 0; i < 16; i++) {
			const l = new Float32Array(128);
			const r = new Float32Array(128);
			if (i === 0) l[12] = -0.75;
			if (i === 5) r[0] = 0.25;
			node.process([[l, r]], []);
		}
		expect(messages.at(-1)?.peaks).toEqual([0.75, 0.25]);
		for (let i = 0; i < 16; i++)
			node.process([[new Float32Array(128), new Float32Array(128)]], []);
		expect(messages.at(-1)?.peaks).toEqual([0, 0]);
	});
	test("reset discards previous peaks and tags future reports with the new epoch", () => {
		const { node, messages } = processor();
		node.process([[new Float32Array(128).fill(1)]], []);
		node.port.onmessage({ data: { epoch: 7 } });
		for (let i = 0; i < 16; i++) node.process([[new Float32Array(128)]], []);
		expect(messages.at(-1)).toEqual({ epoch: 7, peaks: [0, 0] });
	});
});
