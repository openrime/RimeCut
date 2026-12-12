// Run program-readbacks.html through the repository's performance Vite config.
function assert(condition, message) {
	if (!condition) throw new Error(message);
}

export async function verifyProgramReadbacks(wasm) {
	await wasm.initializeGpu();
	const setup = () => {
		wasm.initCompositorOffscreen(new OffscreenCanvas(4, 4), 4, 4);
		const source = new OffscreenCanvas(4, 4);
		source.getContext("2d").fillRect(0, 0, 4, 4);
		wasm.uploadTexture({ id: "fixture", source, width: 4, height: 4 });
	};
	const colors = [
		[1, 0, 0, 1],
		[0, 1, 0, 1],
		[0, 0, 1, 1],
	];
	const submit = (frameIndex) =>
		wasm.runProgramPasses({
			instanceKey: "fixture",
			sourceTextureId: "fixture",
			sourceWidth: 4,
			sourceHeight: 4,
			frameIndex,
			passes: colors.flatMap((color, index) => {
				const id = "plane-" + index;
				const namespace = "fixture/" + index;
				return [
					{
						op: "clear",
						namespace,
						resources: [
							{
								kind: "texture",
								id,
								width: 3,
								height: 2,
								format: "rgba8unorm",
							},
						],
						clear: { target: { kind: "texture", id }, color },
					},
					{
						op: "readback",
						namespace,
						readback: { id, source: { kind: "named", id } },
					},
				];
			}),
		});
	const verify = (batch, frame) => {
		assert(batch.length === colors.length, "incomplete batch");
		for (const [i, result] of batch.entries()) {
			assert(
				result.id === "plane-" + i && result.frameIndex === frame,
				"readback identity",
			);
			assert(
				result.width === 3 && result.height === 2 && result.bytes.length === 24,
				"row packing",
			);
			assert(
				result.bytes.every((v, j) => v === colors[i][j % 4] * 255),
				"pixel mismatch",
			);
		}
	};

	setup();
	const buffer = GPUBuffer.prototype;
	const originalMap = buffer.mapAsync;
	let count = 0;
	let failedMap = 0;
	let release;
	let gates;
	let firstRegistration;
	let thirdCompletion;
	let phase = "reverse completion order";
	const completionOrder = [];
	const resetGate = () => {
		count = 0;
		completionOrder.length = 0;
		gates = colors.map(() => Promise.withResolvers());
		firstRegistration = Promise.withResolvers();
		thirdCompletion = Promise.withResolvers();
		release = () => {
			for (const gate of gates) gate.resolve();
		};
	};
	buffer.mapAsync = async function (...args) {
		const index = ++count;
		firstRegistration.resolve();
		await gates[index - 1].promise;
		if (index === failedMap)
			throw new DOMException("injected map failure", "OperationError");
		try {
			await originalMap.apply(this, args);
			completionOrder.push(index);
		} finally {
			if (index === 3) thirdCompletion.resolve();
		}
	};
	try {
		resetGate();
		const normal = submit(101);
		await firstRegistration.promise;
		const registeredBeforeCompletion = count;
		if (registeredBeforeCompletion !== colors.length) {
			release();
			await normal;
			throw new Error("maps were registered serially");
		}
		gates[2].resolve();
		// Block maps 1 and 2 until the map for plane 3 has completed.
		await thirdCompletion.promise;
		release();
		verify(await normal, 101);
		assert(completionOrder[0] === 3, "fixture did not complete out of order");

		phase = "failed map";
		resetGate();
		failedMap = 2;
		release();
		const failure = await submit(102).then(() => null, String);
		assert(
			failure && /map failed/i.test(failure),
			"a failed map did not reject the batch",
		);
		assert(count === 3, "a failed sibling prevented map registration");

		phase = "compositor replacement";
		failedMap = 0;
		resetGate();
		const abandoned = submit(103).then(() => null, String);
		await firstRegistration.promise;
		wasm.releaseCompositor();
		setup();
		release();
		assert(
			/released during readback/i.test(await abandoned),
			"released batch reached the new compositor",
		);
		phase = "next submission after replacement";
		resetGate();
		release();
		verify(await submit(104), 104);
		return { passed: true, registeredBeforeCompletion, frames: [101, 104] };
	} catch (cause) {
		throw new Error(`WebGPU readback ${phase}: ${String(cause)}`, { cause });
	} finally {
		release?.();
		buffer.mapAsync = originalMap;
		wasm.releaseCompositor();
	}
}
