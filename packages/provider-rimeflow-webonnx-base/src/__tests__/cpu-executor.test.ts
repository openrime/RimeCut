import { beforeEach, describe, expect, mock, test } from "bun:test";

class FakeTensor {
	readonly dispose = mock(() => {});
	constructor(
		readonly type: string,
		readonly data: Float32Array,
		readonly dims: number[],
	) {}
}
class FakeSession {
	readonly release = mock(async () => {});
	runGate: Promise<void> = Promise.resolve();
	readonly output = new FakeTensor("float32", new Float32Array([42]), [1]);
	inputs: FakeTensor[] = [];
	async run(feeds: Record<string, FakeTensor>) {
		this.inputs.push(...Object.values(feeds));
		await this.runGate;
		return { output: this.output };
	}
}
const created: FakeSession[] = [];
const create = mock(async () => {
	const session = new FakeSession();
	created.push(session);
	return session;
});
mock.module("onnxruntime-web", () => ({
	Tensor: FakeTensor,
	InferenceSession: { create },
	env: { wasm: {} },
}));
// This test deliberately loads the provider after installing its ORT boundary mock.
const { createWebOnnxCpuExecutor } = await import("../index");

beforeEach(() => {
	created.length = 0;
	create.mockClear();
});

describe("WebONNX CPU session lifecycle", () => {
	test("concurrent acquires reserve the same pending session and only the last release closes it", async () => {
		const runtime = createWebOnnxCpuExecutor();
		const [first, second] = await Promise.all([
			runtime.createSession("same.onnx"),
			runtime.createSession("same.onnx"),
		]);
		expect(create).toHaveBeenCalledTimes(1);
		await runtime.releaseSession(first);
		expect(created[0].release).not.toHaveBeenCalled();
		await runtime.releaseSession(second);
		expect(created[0].release).toHaveBeenCalledTimes(1);
	});

	test("reacquire cannot get the instance being released, and old cleanup cannot evict its replacement", async () => {
		const runtime = createWebOnnxCpuExecutor();
		const first = await runtime.createSession("same.onnx");
		const release = runtime.releaseSession(first);
		const second = await runtime.createSession("same.onnx");
		await release;
		const third = await runtime.createSession("same.onnx");
		expect(create).toHaveBeenCalledTimes(2);
		expect(created[0].release).toHaveBeenCalledTimes(1);
		expect(created[1].release).not.toHaveBeenCalled();
		await runtime.releaseSession(second);
		expect(created[1].release).not.toHaveBeenCalled();
		await runtime.releaseSession(third);
		expect(created[1].release).toHaveBeenCalledTimes(1);
	});

	test("release drains in-flight run and returned values own copied data", async () => {
		const runtime = createWebOnnxCpuExecutor();
		const handle = await runtime.createSession("model.onnx");
		const gate = Promise.withResolvers<void>();
		created[0].runGate = gate.promise;
		const run = runtime.run(handle, {
			input: { type: "float32", dims: [1], data: new Float32Array([7]) },
		});
		await Promise.resolve();
		const release = runtime.releaseSession(handle);
		expect(created[0].release).not.toHaveBeenCalled();
		gate.resolve();
		const result = await run;
		await release;
		expect(created[0].release).toHaveBeenCalledTimes(1);
		expect(created[0].inputs[0].dispose).toHaveBeenCalledTimes(1);
		expect(created[0].output.dispose).toHaveBeenCalledTimes(1);
		expect(result.output.data).not.toBe(created[0].output.data);
		expect(Array.from(result.output.data)).toEqual([42]);
		await expect(runtime.run(handle, {})).rejects.toThrow(
			"released ONNX session",
		);
	});

	test("different unkeyed model buffers do not share a session", async () => {
		const runtime = createWebOnnxCpuExecutor();
		const [first, second] = await Promise.all([
			runtime.createSession(new Uint8Array([1])),
			runtime.createSession(new Uint8Array([2])),
		]);
		expect(create).toHaveBeenCalledTimes(2);
		await Promise.all([
			runtime.releaseSession(first),
			runtime.releaseSession(second),
		]);
		expect(
			created.every((session) => session.release.mock.calls.length === 1),
		).toBe(true);
	});
});
