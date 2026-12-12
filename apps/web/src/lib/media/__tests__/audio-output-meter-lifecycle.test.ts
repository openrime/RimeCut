import { expect, test } from "bun:test";
import { AudioOutputMeter } from "../audio-output-meter";

class FakeNode {
	connections = new Set<FakeNode>();
	port = {
		onmessage: null as ((event: MessageEvent) => void) | null,
		postMessage() {},
		close() {},
	};
	onprocessorerror: (() => void) | null = null;
	connect(node: FakeNode) {
		this.connections.add(node);
		return node;
	}
	disconnect(node?: FakeNode) {
		if (node) this.connections.delete(node);
		else this.connections.clear();
	}
}

test("late worklet initialization cannot attach after release, reacquire leaves audible route intact", async () => {
	const descriptor = Object.getOwnPropertyDescriptor(
		globalThis,
		"AudioWorkletNode",
	);
	Object.defineProperty(globalThis, "AudioWorkletNode", {
		configurable: true,
		value: FakeNode,
	});
	try {
		let resolveModule = () => {};
		const loaded = new Promise<void>((resolve) => {
			resolveModule = resolve;
		});
		const destination = new FakeNode();
		const context = {
			audioWorklet: { addModule: () => loaded },
			destination,
		} as unknown as AudioContext;
		const source = new FakeNode();
		source.connect(destination);
		const meter = new AudioOutputMeter();
		meter.bind(context, source as unknown as AudioNode);
		const release = meter.acquire();
		release();
		release();
		resolveModule();
		await loaded;
		await Promise.resolve();
		expect(source.connections.size).toBe(1);
		const releaseAgain = meter.acquire();
		await Promise.resolve();
		await Promise.resolve();
		expect(meter.status).toBe("ready");
		expect(source.connections.size).toBe(2);
		const node = [...source.connections].find((n) => n !== destination);
		node?.port.onmessage?.({
			data: { epoch: -1, peaks: [1, 1] },
		} as MessageEvent);
		expect([...meter.peaks]).toEqual([0, 0]);
		releaseAgain();
		expect(source.connections.has(destination)).toBe(true);
		expect(source.connections.size).toBe(1);
		expect(node?.connections.size).toBe(0);
		meter.dispose();
	} finally {
		if (descriptor)
			Object.defineProperty(globalThis, "AudioWorkletNode", descriptor);
		else Reflect.deleteProperty(globalThis, "AudioWorkletNode");
	}
});
